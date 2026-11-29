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
	"os/signal"
	"path/filepath"
	"strings"
)

type renderJob struct {
	Entry string `json:"entry"`
	Dir   string `json:"dir"`
	Lang  string `json:"lang"`
	Voice string `json:"voice"`
	FPS   int    `json:"fps"`
	Width int    `json:"width"`
}

type settings struct {
	renderJob
	output  string
	aoikane string
	hold    float64
	tail    float64
	silent  bool
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	if err := run(ctx, os.Args[1:]); err != nil && !errors.Is(err, flag.ErrHelp) {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func parseSettings(args []string) (settings, error) {
	var s settings
	flags := flag.NewFlagSet("slidev-video", flag.ContinueOnError)
	flags.Usage = func() {
		fmt.Fprintln(flags.Output(), "Usage: pnpm video <deck.md> [options]")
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
	flags.BoolVar(&s.silent, "silent", false, "Render without calling Aoikane")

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
		return s, errors.New("specify one Markdown deck (.md). See pnpm video --help")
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
	if math.IsNaN(s.hold) || math.IsInf(s.hold, 0) || s.hold <= 0 ||
		math.IsNaN(s.tail) || math.IsInf(s.tail, 0) || s.tail < 0 {
		return s, errors.New("--hold must be positive and --tail must be non-negative")
	}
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

	job := filepath.Join(s.Dir, "job.json")
	payload, err := json.Marshal(s.renderJob)
	if err != nil {
		return err
	}
	if err := os.WriteFile(job, payload, 0600); err != nil {
		return err
	}
	audioPath := filepath.Join(s.Dir, "audio.pcm")
	audio, err := os.Create(audioPath)
	if err != nil {
		return err
	}
	renderErr := render(ctx, s, job, audio)
	closeErr := audio.Close()
	if err := errors.Join(renderErr, closeErr); err != nil {
		return err
	}
	result, err := readManifest(s.Dir)
	if err != nil {
		return err
	}
	encoded := filepath.Join(s.Dir, "encoded.mp4")
	fmt.Fprintf(os.Stderr, "Encoding %d frames from %d captures\n", result.Frames, len(result.Captures))
	if err := encode(ctx, s, result, audioPath, encoded); err != nil {
		return err
	}
	if err := os.Rename(encoded, s.output); err != nil {
		return err
	}
	fmt.Println(s.output)
	return nil
}

type speechRequest struct {
	Text  string `json:"text"`
	Voice string `json:"voice"`
}

type speechReply struct {
	Frames int    `json:"frames,omitempty"`
	Error  string `json:"error,omitempty"`
}

const speechPrefix = "slidev-video:speech "

func render(ctx context.Context, s settings, job string, audio io.Writer) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", filepath.Join("scripts", "video", "index.mjs"), job)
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
	protocolErr := serveSpeech(ctx, s, audio, out, in)
	if protocolErr != nil {
		cancel()
	}
	return errors.Join(protocolErr, cmd.Wait())
}

func serveSpeech(ctx context.Context, s settings, audio io.Writer, out io.Reader, in io.Writer) error {
	scanner := bufio.NewScanner(out)
	scanner.Buffer(make([]byte, 64<<10), 1<<20)
	reply := json.NewEncoder(in)
	for scanner.Scan() {
		line := scanner.Text()
		payload, ok := strings.CutPrefix(line, speechPrefix)
		if !ok {
			fmt.Fprintln(os.Stderr, line)
			continue
		}
		var request speechRequest
		if err := json.Unmarshal([]byte(payload), &request); err != nil {
			return fmt.Errorf("read renderer speech request: %w", err)
		}
		frames, err := appendSpeech(ctx, s, audio, request)
		response := speechReply{Frames: frames}
		if err != nil {
			response.Error = err.Error()
		}
		if err := reply.Encode(response); err != nil {
			return fmt.Errorf("reply to renderer: %w", err)
		}
	}
	return scanner.Err()
}
