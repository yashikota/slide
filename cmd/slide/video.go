package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"math"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
)

type renderJob struct {
	Entry         string `json:"entry"`
	Dir           string `json:"dir"`
	Lang          string `json:"lang"`
	Voice         string `json:"voice"`
	FPS           int    `json:"fps"`
	Width         int    `json:"width"`
	HoldFrames    int    `json:"holdFrames"`
	Silent        bool   `json:"silent"`
	RenderWorkers int    `json:"renderWorkers"`
	Realtime      bool   `json:"realtime"`
	Range         string `json:"range,omitempty"`
	// RealtimeWorkers is the number of slides recorded at once with --realtime.
	RealtimeWorkers int `json:"realtimeWorkers"`
	// CacheDir keeps narration and slide clips between real-time runs.
	CacheDir string `json:"cacheDir,omitempty"`
	Rebuild  bool   `json:"rebuild,omitempty"`
}

type settings struct {
	renderJob
	speechWorkers int
	output  string
	aoikane string
	hold    float64
	tail    float64
}

func parseSettings(args []string) (settings, error) {
	var s settings
	flags := flag.NewFlagSet("slidev-video", flag.ContinueOnError)
	flags.Usage = func() {
		fmt.Fprintln(flags.Output(), "Usage: slide export --video <deck.md> [options]")
		flags.PrintDefaults()
	}
	flags.StringVar(&s.output, "output", "", "MP4 destination (default: <deck>.mp4)")
	flags.StringVar(&s.output, "o", "", "Alias for --output")
	flags.StringVar(&s.Lang, "lang", "", "Narration language (ja or en, default: deck lang, then ja)")
	flags.StringVar(&s.Voice, "voice", "", "Aoikane voice (default: aoi or en-alba)")
	flags.StringVar(&s.aoikane, "aoikane-url", "http://127.0.0.1:8080", "Aoikane server URL")
	flags.IntVar(&s.FPS, "fps", 30, "Frame rate (24, 25, 30, 50 or 60)")
	flags.IntVar(&s.Width, "width", 1920, "Output width, in pixels")
	flags.Float64Var(&s.hold, "hold", 0.8, "Minimum seconds per click state")
	flags.Float64Var(&s.tail, "tail", 0.25, "Pause in seconds after narration")
	flags.BoolVar(&s.Silent, "silent", false, "Render without calling Aoikane")
	flags.IntVar(&s.RenderWorkers, "render-workers", 1, "Experimental Chromium render workers (1–8)")
	flags.BoolVar(&s.Realtime, "realtime", false, "Synthesize all narration first, then record each slide in real time")
	flags.StringVar(&s.Range, "range", "", "Slides to record with --realtime, e.g. 1,3-5 (default: all)")
	flags.BoolVar(&s.Rebuild, "rebuild", false, "With --realtime, discard cached narration and clips")
	flags.IntVar(&s.speechWorkers, "speech-workers", 2, "Slides whose narration is synthesized at once (1–8)")
	flags.IntVar(&s.RealtimeWorkers, "realtime-workers", 2, "Slides recorded at once with --realtime (1–4)")

	// flag stops at a positional argument. Resume after the deck so flags can
	// appear on either side of it.
	for len(args) > 0 {
		if err := flags.Parse(args); err != nil {
			return s, err
		}
		rest := flags.Args()
		if len(rest) == 0 {
			break
		}
		if s.Entry != "" {
			return s, errors.New("specify exactly one Markdown deck")
		}
		s.Entry, args = rest[0], rest[1:]
	}
	if !strings.EqualFold(filepath.Ext(s.Entry), ".md") {
		return s, errors.New("specify one Markdown deck (.md). See slide export --video --help")
	}
	if s.output == "" {
		s.output = strings.TrimSuffix(s.Entry, filepath.Ext(s.Entry)) + ".mp4"
	}
	if !strings.EqualFold(filepath.Ext(s.output), ".mp4") {
		return s, errors.New("output must be an .mp4 file")
	}
	switch s.FPS {
	case 24, 25, 30, 50, 60:
	default:
		return s, errors.New("--fps must be 24, 25, 30, 50 or 60")
	}
	if s.Width < 2 || s.Width%2 != 0 {
		return s, errors.New("--width must be a positive even integer")
	}
	if s.RenderWorkers < 1 || s.RenderWorkers > 8 {
		return s, errors.New("--render-workers must be between 1 and 8")
	}
	if s.Realtime && s.RenderWorkers != 1 {
		return s, errors.New("--render-workers cannot be combined with --realtime")
	}
	if s.speechWorkers < 1 || s.speechWorkers > 8 {
		return s, errors.New("--speech-workers must be between 1 and 8")
	}
	if s.RealtimeWorkers < 1 || s.RealtimeWorkers > 8 {
		return s, errors.New("--realtime-workers must be between 1 and 8")
	}
	if s.Rebuild && !s.Realtime {
		return s, errors.New("--rebuild requires --realtime")
	}
	if s.Range != "" && !s.Realtime {
		return s, errors.New("--range requires --realtime")
	}
	if math.IsNaN(s.hold) || math.IsInf(s.hold, 0) || s.hold <= 0 ||
		math.IsNaN(s.tail) || math.IsInf(s.tail, 0) || s.tail < 0 {
		return s, errors.New("--hold must be positive and --tail must be non-negative")
	}
	s.HoldFrames = max(1, int(math.Ceil(s.hold*float64(s.FPS))))
	endpoint, err := url.Parse(s.aoikane)
	if err != nil || endpoint.Host == "" || (endpoint.Scheme != "http" && endpoint.Scheme != "https") {
		return s, errors.New("--aoikane-url must be an absolute HTTP or HTTPS URL")
	}
	endpoint.Path, endpoint.RawPath, endpoint.RawQuery, endpoint.Fragment = "/v1/synthesize", "", "", ""
	s.aoikane = endpoint.String()
	return s, nil
}

func run(ctx context.Context, args []string) error {
	s, err := parseSettings(args)
	if err != nil {
		return err
	}
	s.Entry, err = filepath.Abs(s.Entry)
	if err != nil {
		return err
	}
	s.output, err = filepath.Abs(s.output)
	if err != nil {
		return err
	}
	parent := filepath.Dir(s.output)
	if err := os.MkdirAll(parent, 0755); err != nil {
		return err
	}
	s.Dir, err = os.MkdirTemp(parent, ".slidev-video-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(s.Dir)
	if s.Realtime {
		// <output dir>/.cache/<output name>/ holds narration and slide clips,
		// so the next run re-creates only what changed.
		s.CacheDir = filepath.Join(parent, ".cache", strings.TrimSuffix(filepath.Base(s.output), filepath.Ext(s.output)))
		if s.Rebuild {
			if err := os.RemoveAll(s.CacheDir); err != nil {
				return err
			}
		}
		if err := os.MkdirAll(filepath.Join(s.CacheDir, "audio"), 0755); err != nil {
			return err
		}
	}

	job := filepath.Join(s.Dir, "job.json")
	payload, err := json.Marshal(s.renderJob)
	if err != nil {
		return err
	}
	if err := os.WriteFile(job, payload, 0600); err != nil {
		return err
	}
	if err := render(ctx, s, job); err != nil {
		return err
	}
	result, err := readManifest(s.Dir, s.Realtime)
	if err != nil {
		return err
	}
	if s.Realtime && s.Range == "" {
		if err := pruneAudio(s); err != nil {
			return err
		}
	}
	audioPath := filepath.Join(s.Dir, "audio.pcm")
	if err := assembleAudio(s, result, audioPath); err != nil {
		return err
	}
	encoded := filepath.Join(s.Dir, "encoded.mp4")
	if s.Realtime {
		fmt.Fprintf(os.Stderr, "Joining %d clips (%d frames)\n", len(result.Clips), result.Frames)
		err = mux(ctx, s, result, audioPath, encoded)
	} else {
		fmt.Fprintf(os.Stderr, "Encoding %d frames from %d captures\n", result.Frames, len(result.Captures))
		err = encode(ctx, s, result, audioPath, encoded)
	}
	if err != nil {
		return err
	}
	if err := os.Rename(encoded, s.output); err != nil {
		return err
	}
	fmt.Println(s.output)
	return nil
}

type speechClip struct {
	ID   int    `json:"id"`
	Text string `json:"text"`
}

type speechRequest struct {
	Voice string       `json:"voice"`
	Clips []speechClip `json:"clips"`
}

type speechReply struct {
	ID     int    `json:"id"`
	Frames int    `json:"frames,omitempty"`
	Error  string `json:"error,omitempty"`
}

const speechPrefix = "slidev-video:speech "

func render(ctx context.Context, s settings, job string) error {
	root, err := slideRoot()
	if err != nil {
		return err
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	script := "index.mjs"
	if s.Realtime {
		script = "realtime.mjs"
	}
	cmd := exec.CommandContext(ctx, "node", filepath.Join(root, "scripts", "video", script), job)
	cmd.Stderr = os.Stderr
	in, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	protocolErr := serveSpeech(ctx, s, out, in)
	if protocolErr != nil {
		cancel()
	}
	return errors.Join(protocolErr, cmd.Wait())
}

func serveSpeech(ctx context.Context, s settings, out io.Reader, in io.WriteCloser) error {
	ctx, cancel := context.WithCancel(ctx)
	var workers sync.WaitGroup
	slots := make(chan struct{}, s.speechWorkers)
	var replyMu sync.Mutex
	var replyErr error
	reply := json.NewEncoder(in)

	scanErr := func() error {
		reader := bufio.NewReader(out)
		for {
			line, err := reader.ReadString('\n')
			if err != nil {
				if errors.Is(err, io.EOF) {
					return nil
				}
				return err
			}
			line = strings.TrimRight(line, "\r\n")
			payload, ok := strings.CutPrefix(line, speechPrefix)
			if !ok {
				fmt.Fprintln(os.Stderr, line)
				continue
			}
			var request speechRequest
			if err := json.Unmarshal([]byte(payload), &request); err != nil {
				return fmt.Errorf("read renderer speech request: %w", err)
			}
			select {
			case slots <- struct{}{}:
			case <-ctx.Done():
				return ctx.Err()
			}
			workers.Add(1)
			go func(request speechRequest) {
				defer workers.Done()
				defer func() { <-slots }()
				for _, clip := range request.Clips {
					if ctx.Err() != nil {
						return
					}
					frames, err := prepareClip(ctx, s, request.Voice, clip)
					response := speechReply{ID: clip.ID, Frames: frames}
					if err != nil {
						response.Error = err.Error()
					}
					replyMu.Lock()
					err = reply.Encode(response)
					if err != nil && replyErr == nil {
						replyErr = fmt.Errorf("reply to renderer: %w", err)
						cancel()
						in.Close()
					}
					replyMu.Unlock()
					if err != nil {
						return
					}
				}
			}(request)
		}
	}()
	cancel()
	workers.Wait()
	return errors.Join(scanErr, replyErr)
}
