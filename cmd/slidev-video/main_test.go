package main

import (
	"bytes"
	"context"
	"strings"
	"testing"
)

func TestParseSettings(t *testing.T) {
	s, err := parseSettings([]string{"--lang", "en", "slides.md", "--fps", "24", "-o", "talk.mp4"})
	if err != nil {
		t.Fatal(err)
	}
	if s.Entry != "slides.md" || s.Lang != "en" || s.FPS != 24 || s.output != "talk.mp4" {
		t.Fatalf("unexpected settings: %+v", s)
	}
	if _, err := parseSettings([]string{"slides.md", "--theme", "biim"}); err == nil {
		t.Fatal("theme overrides belong in the deck")
	}
}

func TestSpeechProtocolPadsToWholeFrames(t *testing.T) {
	s, err := parseSettings([]string{"slides.md", "--silent", "--hold", "0.61", "--fps", "24"})
	if err != nil {
		t.Fatal(err)
	}
	var pcm, reply bytes.Buffer
	input := strings.NewReader(speechPrefix + `{"text":"Example","voice":"en-alba"}` + "\n")
	if err := serveSpeech(context.Background(), s, &pcm, input, &reply); err != nil {
		t.Fatal(err)
	}
	if got := reply.String(); got != "{\"frames\":15}\n" {
		t.Fatalf("unexpected reply: %s", got)
	}
	if got := pcm.Len(); got != 15*(sampleRate/24)*2 {
		t.Fatalf("unexpected PCM size: %d", got)
	}
}
