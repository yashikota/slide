package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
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

func synthesize(ctx context.Context, endpoint string, request speechRequest) ([]byte, error) {
	body, err := json.Marshal(map[string]string{"text": request.Text, "voice": request.Voice, "format": "wav"})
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
		return nil, fmt.Errorf("Aoikane (%s) returned HTTP %d: %s", request.Voice, res.StatusCode, message)
	}

	cmd := ffmpeg(ctx, "-f", "wav", "-i", "pipe:0", "-ar", strconv.Itoa(sampleRate), "-ac", "1", "-f", "s16le", "pipe:1")
	cmd.Stdin = res.Body
	return cmd.Output()
}

func appendSpeech(ctx context.Context, s settings, audio io.Writer, request speechRequest) (int, error) {
	var pcm []byte
	if !s.silent && request.Text != "" {
		var err error
		pcm, err = synthesize(ctx, s.aoikane, request)
		if err != nil {
			return 0, err
		}
	}
	samplesPerFrame := sampleRate / s.FPS
	samples := len(pcm) / 2
	paddedSamples := samples
	if samples > 0 {
		paddedSamples += int(math.Round(s.tail * sampleRate))
	}
	frames := max(1, int(math.Ceil(s.hold*float64(s.FPS))), (paddedSamples+samplesPerFrame-1)/samplesPerFrame)
	if _, err := audio.Write(pcm); err != nil {
		return 0, err
	}
	var silence [64 << 10]byte
	for remaining := (frames*samplesPerFrame - samples) * 2; remaining > 0; {
		written, err := audio.Write(silence[:min(remaining, len(silence))])
		if err != nil {
			return 0, err
		}
		if written == 0 {
			return 0, io.ErrShortWrite
		}
		remaining -= written
	}
	return frames, nil
}

type capture struct {
	Frame int    `json:"frame"`
	Name  string `json:"name"`
}

type manifest struct {
	Frames   int       `json:"frames"`
	Captures []capture `json:"captures"`
}

func readManifest(dir string) (manifest, error) {
	var result manifest
	data, err := os.ReadFile(filepath.Join(dir, "rendered.json"))
	if err != nil {
		return result, err
	}
	if err := json.Unmarshal(data, &result); err != nil {
		return result, err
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
