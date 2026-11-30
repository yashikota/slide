package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

const sampleRate = 48000

var aoikaneClient = &http.Client{Timeout: 3 * time.Minute}

func ffmpeg(ctx context.Context, args ...string) *exec.Cmd {
	name := os.Getenv("FFMPEG")
	if name == "" {
		name = "ffmpeg"
	}
	cmd := exec.CommandContext(ctx, name, append([]string{"-hide_banner", "-loglevel", "error"}, args...)...)
	cmd.Stderr = os.Stderr
	return cmd
}

func synthesize(ctx context.Context, endpoint, voice, text string) ([]byte, error) {
	body, err := json.Marshal(map[string]string{"text": text, "voice": voice, "format": "wav"})
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if token := os.Getenv("AOIKANE_TOKEN"); token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	res, err := aoikaneClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("connect to Aoikane (start it with aoikane serve): %w", err)
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		message, _ := io.ReadAll(io.LimitReader(res.Body, 8192))
		return nil, fmt.Errorf("Aoikane (%s) returned HTTP %d: %s", voice, res.StatusCode, message)
	}

	cmd := ffmpeg(ctx, "-f", "wav", "-i", "pipe:0", "-ar", strconv.Itoa(sampleRate), "-ac", "1", "-f", "s16le", "pipe:1")
	cmd.Stdin = res.Body
	return cmd.Output()
}

func clipPath(dir string, id int) string {
	return filepath.Join(dir, fmt.Sprintf("speech-%d.pcm", id))
}

var usedAudio sync.Map

// audioKey names a cached narration segment. Clear the cache with --rebuild
// after changing the Aoikane model or version.
func audioKey(s settings, voice, text string) string {
	sum := sha256.Sum256([]byte(fmt.Sprintf("%s\x00%s\x00%d\x00%g\x00%d", voice, text, s.FPS, s.tail, s.HoldFrames)))
	return hex.EncodeToString(sum[:16])
}

func prepareClip(ctx context.Context, s settings, voice string, clip speechClip) (int, error) {
	if s.CacheDir == "" {
		return synthesizeClip(ctx, s, voice, clip)
	}
	cached := filepath.Join(s.CacheDir, "audio", audioKey(s, voice, clip.Text)+".pcm")
	usedAudio.Store(filepath.Base(cached), true)
	if data, err := os.ReadFile(cached); err == nil {
		bytesPerFrame := sampleRate / s.FPS * 2
		if len(data)%bytesPerFrame == 0 && len(data) > 0 {
			return len(data) / bytesPerFrame, os.WriteFile(clipPath(s.Dir, clip.ID), data, 0600)
		}
	}
	frames, err := synthesizeClip(ctx, s, voice, clip)
	if err != nil {
		return 0, err
	}
	data, err := os.ReadFile(clipPath(s.Dir, clip.ID))
	if err != nil {
		return 0, err
	}
	partial := cached + ".partial"
	if err := os.WriteFile(partial, data, 0644); err != nil {
		return 0, err
	}
	return frames, os.Rename(partial, cached)
}

// pruneAudio deletes cached narration that the deck no longer uses.
func pruneAudio(s settings) error {
	folder := filepath.Join(s.CacheDir, "audio")
	entries, err := os.ReadDir(folder)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if _, ok := usedAudio.Load(entry.Name()); !ok {
			if err := os.Remove(filepath.Join(folder, entry.Name())); err != nil {
				return err
			}
		}
	}
	return nil
}

func synthesizeClip(ctx context.Context, s settings, voice string, clip speechClip) (int, error) {
	pcm, err := synthesize(ctx, s.aoikane, voice, clip.Text)
	if err != nil {
		return 0, err
	}
	samplesPerFrame := sampleRate / s.FPS
	samples := len(pcm) / 2
	paddedSamples := samples
	if samples > 0 {
		paddedSamples += int(math.Round(s.tail * sampleRate))
	}
	frames := max(s.HoldFrames, (paddedSamples+samplesPerFrame-1)/samplesPerFrame)
	file, err := os.Create(clipPath(s.Dir, clip.ID))
	if err != nil {
		return 0, err
	}
	_, err = file.Write(pcm)
	if err == nil {
		err = writeSilence(file, int64(frames*samplesPerFrame-samples)*2)
	}
	return frames, errors.Join(err, file.Close())
}

func writeSilence(audio io.Writer, remaining int64) error {
	var silence [64 << 10]byte
	for remaining > 0 {
		written, err := audio.Write(silence[:min(remaining, int64(len(silence)))])
		if err != nil {
			return err
		}
		if written == 0 {
			return io.ErrShortWrite
		}
		remaining -= int64(written)
	}
	return nil
}

type capture struct {
	Frame int    `json:"frame"`
	Name  string `json:"name"`
}

type speechOffset struct {
	ID    int `json:"id"`
	Frame int `json:"frame"`
}

type manifest struct {
	Speech   []speechOffset `json:"speech"`
	Frames   int            `json:"frames"`
	Captures []capture      `json:"captures"`
	Clips    []string       `json:"clips"`
}

func readManifest(dir string, realtime bool) (manifest, error) {
	var result manifest
	data, err := os.ReadFile(filepath.Join(dir, "rendered.json"))
	if err != nil {
		return result, err
	}
	if err := json.Unmarshal(data, &result); err != nil {
		return result, err
	}
	if realtime {
		if result.Frames <= 0 || len(result.Clips) == 0 {
			return result, fmt.Errorf("renderer returned no clips")
		}
		for i, name := range result.Clips {
			if !filepath.IsAbs(name) && name != fmt.Sprintf("clip-%04d.mp4", i) {
				return result, fmt.Errorf("renderer returned an invalid clip at index %d", i)
			}
		}
		return result, nil
	}
	if result.Frames <= 0 || len(result.Captures) == 0 || result.Captures[0].Frame != 0 {
		return result, fmt.Errorf("renderer returned no initial frame")
	}
	for i, shot := range result.Captures {
		if shot.Name != fmt.Sprintf("frame-%d.png", i) || shot.Frame >= result.Frames ||
			(i > 0 && shot.Frame <= result.Captures[i-1].Frame) {
			return result, fmt.Errorf("renderer returned an invalid capture at index %d", i)
		}
	}
	return result, nil
}

func assembleAudio(s settings, result manifest, path string) (err error) {
	audio, err := os.Create(path)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, audio.Close()) }()
	bytesPerFrame := int64(sampleRate / s.FPS * 2)
	var position int64
	for _, clip := range result.Speech {
		offset := int64(clip.Frame) * bytesPerFrame
		if clip.ID < 0 || offset < position || clip.Frame >= result.Frames {
			return fmt.Errorf("renderer returned an invalid speech offset at frame %d", clip.Frame)
		}
		if err := writeSilence(audio, offset-position); err != nil {
			return err
		}
		file, err := os.Open(clipPath(s.Dir, clip.ID))
		if err != nil {
			return err
		}
		size, err := io.Copy(audio, file)
		if err := errors.Join(err, file.Close()); err != nil {
			return err
		}
		position = offset + size
	}
	end := int64(result.Frames) * bytesPerFrame
	if position > end {
		return fmt.Errorf("narration exceeds the rendered duration")
	}
	return writeSilence(audio, end-position)
}

func encode(ctx context.Context, s settings, result manifest, audio, output string) error {
	list := filepath.Join(s.Dir, "frames.ffconcat")
	if err := writeConcat(list, s.FPS, result); err != nil {
		return err
	}
	filter := fmt.Sprintf("fps=%d,trim=end_frame=%d", s.FPS, result.Frames)
	return ffmpeg(ctx,
		"-y", "-f", "concat", "-safe", "0", "-i", list,
		"-f", "s16le", "-ar", strconv.Itoa(sampleRate), "-ac", "1", "-i", audio,
		"-map", "0:v", "-map", "1:a", "-vf", filter,
		"-c:v", "libx264", "-preset", "fast", "-crf", "18", "-pix_fmt", "yuv420p",
		"-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", output,
	).Run()
}

func writeConcat(path string, fps int, result manifest) error {
	file, err := os.Create(path)
	if err != nil {
		return err
	}
	defer file.Close()
	out := bufio.NewWriter(file)
	durationAt := func(frame int) int64 {
		return (int64(frame)*1_000_000 + int64(fps)/2) / int64(fps)
	}
	fmt.Fprintln(out, "ffconcat version 1.0")
	for i, shot := range result.Captures {
		next := result.Frames
		if i+1 < len(result.Captures) {
			next = result.Captures[i+1].Frame
		}
		micros := durationAt(next) - durationAt(shot.Frame)
		fmt.Fprintf(out, "file '%s'\noption framerate %d\nduration %d.%06d\n",
			shot.Name, fps, micros/1_000_000, micros%1_000_000)
	}
	// Extend the last capture to the end so FFmpeg can fill its hold.
	last := result.Captures[len(result.Captures)-1]
	fmt.Fprintf(out, "file '%s'\noption framerate %d\n", last.Name, fps)
	return out.Flush()
}

// mux joins the real-time clips without re-encoding them and adds the
// narration track. Each clip already has its planned number of frames.
func mux(ctx context.Context, s settings, result manifest, audio, output string) error {
	list := filepath.Join(s.Dir, "clips.ffconcat")
	var body strings.Builder
	body.WriteString("ffconcat version 1.0\n")
	for _, name := range result.Clips {
		fmt.Fprintf(&body, "file '%s'\n", strings.ReplaceAll(filepath.ToSlash(name), "'", `'\''`))
	}
	if err := os.WriteFile(list, []byte(body.String()), 0600); err != nil {
		return err
	}
	return ffmpeg(ctx,
		"-y", "-f", "concat", "-safe", "0", "-i", list,
		"-f", "s16le", "-ar", strconv.Itoa(sampleRate), "-ac", "1", "-i", audio,
		"-map", "0:v", "-map", "1:a", "-c:v", "copy",
		"-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", output,
	).Run()
}
