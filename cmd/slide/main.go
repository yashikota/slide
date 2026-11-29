package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
)

const usage = `Usage: slide <command> [options]

Commands:
  export [deck.md]          Export PDF (default), PNG, PPTX or Markdown
  export --video <deck.md>  Generate <deck>.mp4 with optional narration`

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	if err := runCommand(ctx, os.Args[1:]); err != nil && !errors.Is(err, flag.ErrHelp) {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func runCommand(ctx context.Context, args []string) error {
	if len(args) == 0 {
		fmt.Println(usage)
		return nil
	}
	switch args[0] {
	case "help", "-h", "--help":
		fmt.Println(usage)
		return nil
	case "export":
		args := args[1:]
		for index, arg := range args {
			if arg == "--" {
				break
			}
			if arg == "--video" {
				return run(ctx, append(args[:index:index], args[index+1:]...))
			}
		}
		root, err := slideRoot()
		if err != nil {
			return err
		}
		entry := filepath.Join(root, "node_modules", "@slidev", "cli", "bin", "slidev.mjs")
		cmd := exec.CommandContext(ctx, "node", append([]string{entry, "export"}, args...)...)
		cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
		return cmd.Run()
	default:
		return fmt.Errorf("unknown command %q. See slide --help", args[0])
	}
}

func slideRoot() (string, error) {
	if home := os.Getenv("SLIDE_HOME"); home != "" {
		if home, err := filepath.Abs(home); err == nil && hasSlideAssets(home) {
			return home, nil
		}
		return "", errors.New("SLIDE_HOME must point to a slide checkout with dependencies installed (pnpm install)")
	}
	cwd, _ := os.Getwd()
	exe, _ := os.Executable()
	for _, dir := range []string{cwd, filepath.Dir(exe)} {
		for filepath.IsAbs(dir) {
			if hasSlideAssets(dir) {
				return dir, nil
			}
			parent := filepath.Dir(dir)
			if parent == dir {
				break
			}
			dir = parent
		}
	}
	return "", errors.New("slide runtime not found. Run pnpm install in the slide checkout or set SLIDE_HOME to it")
}

func hasSlideAssets(dir string) bool {
	for _, file := range []string{"scripts/video/index.mjs", "node_modules/@slidev/cli/bin/slidev.mjs"} {
		info, err := os.Stat(filepath.Join(dir, file))
		if err != nil || !info.Mode().IsRegular() {
			return false
		}
	}
	return true
}
