package main

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestParseSettings(t *testing.T) {
	s, err := parseSettings([]string{"--lang", "en", "slides.md", "--fps", "24", "-o", "talk.mp4"})
	if err != nil {
		t.Fatal(err)
	}
	if s.Entry != "slides.md" || s.Lang != "en" || s.FPS != 24 || s.output != "talk.mp4" || s.RenderWorkers != 1 {
		t.Fatalf("unexpected settings: %+v", s)
	}
	if _, err := parseSettings([]string{"slides.md", "--theme", "biim"}); err == nil {
		t.Fatal("theme overrides belong in the deck")
	}
	if _, err := parseSettings([]string{"slides.md", "--render-workers", "0"}); err == nil {
		t.Fatal("render workers must be positive")
	}
	parallel, err := parseSettings([]string{"slides.md", "--render-workers", "4"})
	if err != nil || parallel.RenderWorkers != 4 {
		t.Fatalf("expected four render workers, got %d: %v", parallel.RenderWorkers, err)
	}
}

func TestAssembleAudioKeepsSpeechOffsets(t *testing.T) {
	s, err := parseSettings([]string{"slides.md", "--hold", "0.61", "--fps", "24"})
	if err != nil {
		t.Fatal(err)
	}
	if s.HoldFrames != 15 {
		t.Fatalf("minimum hold is %d frames, want 15", s.HoldFrames)
	}
	s.Dir = t.TempDir()
	bytesPerFrame := sampleRate / s.FPS * 2
	first := bytes.Repeat([]byte{1}, bytesPerFrame)
	second := bytes.Repeat([]byte{2}, bytesPerFrame)
	if err := os.WriteFile(clipPath(s.Dir, 1), second, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(clipPath(s.Dir, 0), first, 0600); err != nil {
		t.Fatal(err)
	}
	result := manifest{
		Frames: 6,
		Speech: []speechOffset{{ID: 0, Frame: 1}, {ID: 1, Frame: 3}},
	}
	output := filepath.Join(s.Dir, "audio.pcm")
	if err := assembleAudio(s, result, output); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(output)
	if err != nil {
		t.Fatal(err)
	}
	want := make([]byte, result.Frames*bytesPerFrame)
	copy(want[bytesPerFrame:], first)
	copy(want[3*bytesPerFrame:], second)
	if !bytes.Equal(got, want) {
		t.Fatalf("PCM differs from the expected speech and silence at frame offsets (length %d, want %d)", len(got), len(want))
	}
}

func TestParseRealtimeSettings(t *testing.T) {
	s, err := parseSettings([]string{"slides.md", "--realtime", "--range", "2,4-5"})
	if err != nil || !s.Realtime || s.Range != "2,4-5" || s.RealtimeWorkers != 2 {
		t.Fatalf("unexpected real-time settings: %+v, %v", s, err)
	}
	if _, err := parseSettings([]string{"slides.md", "--range", "1"}); err == nil {
		t.Fatal("--range needs --realtime")
	}
	if _, err := parseSettings([]string{"slides.md", "--realtime", "--render-workers", "2"}); err == nil {
		t.Fatal("real-time mode records with one browser page")
	}
	if _, err := parseSettings([]string{"slides.md", "--realtime", "--realtime-workers", "9"}); err == nil {
		t.Fatal("at most eight real-time workers")
	}
}
