---
name: muse-app-media
description: Generate, edit, or animate images and videos, or generate spoken audio, as local files with the muse-app CLI. Use when the user wants a saved media file, an edit of a previous generated image, a video from a reference image, or speech/audio from text.
---

# Muse App Media

Generate media through the CLI and use the saved local file as the artifact:

```bash
muse-app image "a blue cat" -o ./blue-cat.png --size 1024x1024
muse-app video "the blue cat waves" -o ./blue-cat.mp4 --seconds 5
muse-app audio "Hello from Muse" -o ./hello.mp3 --voice alloy
```

## Routing

- Generate, edit, or animate media and save a file: use `muse-app image` or `muse-app video`. Generate speech or other audio from text: use `muse-app audio` (alias `muse-app speech`).
- Discuss, describe, analyze, or refine an idea: use general chat.
- Integrate from another application or remote service: use the gateway HTTP media endpoints.
- Do not use general chat or `muse-app ask` as the generation transport, and do not start the gateway just to generate a local file.

## Long prompts

Use an inline prompt only when it is short. For a long, multiline, or highly detailed prompt — a storyboard, character lock, scene breakdown, or audio script — write the exact prompt to a UTF-8 text file with the file-writing tool, then pass that file to the CLI:

```bash
muse-app video --prompt-file ./prompt.txt -o ./scene.mp4 --seconds 5 --aspect-ratio 9:16
muse-app image --prompt-file ./prompt.txt -i ./reference.png -o ./scene.png
muse-app audio --prompt-file ./script.txt -o ./voice.mp3 --voice alloy
```

- Do not inline a big prompt in the shell command, and do not use a heredoc, `echo`/`printf`, or `"$(cat prompt.txt)"`; the file avoids quoting errors, command-length limits, and repeating the prompt in the transcript.
- Keep the prompt file until generation succeeds so a retry or follow-up edit can reuse or revise it. Reference images still attach separately with `-i`/`-r`.
- `--prompt-file` cannot be combined with a positional prompt. `--prompt-file -` reads stdin, but a real file is preferred for agent clients because it can be inspected and reused.
- A prompt file does not raise the limit: prompts are still capped at 8,000 characters. If the draft is longer, condense it while preserving identity, continuity, action, camera, dialogue, and negative constraints, or split it into separate generations.

## Editing and chaining

The previous output file is the state. Attach it with `-i` (or `-r`/`--reference`); do not bind to a Muse workspace media ID, which may already be cleaned up.

```bash
muse-app image "add a red hat to this blue cat, keep the same cat, pose, background, and style" -i ./blue-cat.png -o ./blue-cat-hat.png
muse-app image "make the hat striped" -i ./blue-cat-hat.png -o ./blue-cat-striped-hat.png
muse-app video "the blue cat waves" -i ./blue-cat-hat.png -o ./blue-cat-hat.mp4 --seconds 5
```

- Keep the returned output path from every generation and pass that file with `-i`/`-r` for the next edit.
- Write each edit to a new versioned filename instead of overwriting the source; pass `--force` only when overwriting is intended.
- State explicitly what must remain unchanged: identity, pose, composition, background, and style.
- Image edits accept up to 8 reference images; video accepts at most 1. References must be local raster image files.
- Editing an existing video file directly is not supported; edit or regenerate from a reference image, or extract a representative frame and generate a new clip.

## Options and failure handling

- `-o, --output <path>` sets the output file; without it, the generated filename is used in the current directory. Existing files are not overwritten unless `--force` is passed. `-o -` pipes raw media bytes to stdout instead (not with `--json`, `--force`, or a terminal); prefer a file path when the artifact must be kept or chained into an edit.
- `-a, --aspect-ratio <r>` is an aspect-ratio hint for image or video (`1:1`, `16:9`, `9:16`, `4:3`, `3:4`, `3:2`, `2:3`, `4:5`, `5:4`, `21:9`); do not combine it with `--size`. `--size <WxH>` is a size hint for image or video; `--format png|jpeg|webp` is an image output hint; `--seconds <1-30>` is a video duration hint. For audio, `--format mp3|opus|aac|flac|wav|pcm|ogg|m4a`, `--voice <voice>`, `--instructions <text>`, and `--speed <0.25-4>` are hints; without `--format`, a known image or audio output extension selects the format (so `-o kdb.png` asks for PNG). Muse chooses the actual dimensions, duration, voice, and container; if it returns a different container, the CLI saves the file with the corrected extension (for example `kdb.webp`) and prints the actual path — always use the printed or `--json` path, never assume the requested filename exists.
- `--json` prints metadata only (path, MIME type, bytes, dimensions, duration when known), never binary data.
- Generation can take tens of seconds, longer for video and audio. Wait for the command to finish; do not retry blindly, because each attempt consumes time and quota.
- After generation, verify the output file exists and is non-empty before presenting it.
- If the CLI fails, report its error. Do not fall back to chat generation, which can silently produce an unusable result instead of a file.
- On auth failure, tell the user to run `muse-app login` or sign in at muse.ai in their browser, then retry.
