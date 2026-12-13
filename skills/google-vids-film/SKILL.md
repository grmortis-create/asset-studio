---
name: google-vids-film
description: Make a continuous AI film in Google Vids from one opening image, with Claude Code. Covers Vids MCP setup, the Extract-Extend-Stitch loop past the 10-second limit, three character-consistency techniques ("Remind" face lock, environment-first prompts, smart trims), and the auto-edit (Kokoro voice, Lyria music, captions).
metadata:
  category: video
  updated: 2026-12-08
  source: https://www.youtube.com/watch?v=LekpL-4Nh2c
  confidence: verified from the transcript and the Vids MCP README
  requires: vids MCP server (installed on this PC, see below)
disable-model-invocation: true
---

# Google Vids continuous film

Source: **"Claude Code Made This Entire AI Film in Google Vids (Free Plugin)"** by Guney Topcu ·
AI Made Easy (2026-12-04, `https://www.youtube.com/watch?v=LekpL-4Nh2c`). The method below is the
one in the video. The transcript with timestamps is in
[transcript](references/transcript.md); the links are in [links](references/links.md).

## What the method makes

A film where every clip continues the previous one, so the result feels like one continuous shot.
The video's example: an 11-generation, 104-second film of a delivery robot, built from a single
opening image, with no manual editing. The tool that does it is **Vids MCP**, a free MCP server
that clicks the real Google Vids buttons in its own Chrome window.

Use this skill when the user asks for a continuous shot, a Short, a product video, a UGC-style ad,
or a film that "extends" a single AI clip.

## Before you promise anything: check the plan

Vids MCP is installed on this PC at `%USERPROFILE%\vids-mcp`, built, and connected to
Claude Code as the MCP server `vids` for every folder. It has 30 tools. `vids_status` must be
signed in to Google before any generation.

1. If `vids_*` tools are not present, install Vids MCP with the README prompt (in
   [links](references/links.md)), restart, then ask for `vids_status` and sign in to the Chrome
   window it opens. Keep that window open.
2. Ask `vids_plan`. The allowance decides the film length. Free account: about 60 seconds of AI
   video a month, 3 to 15 seconds a clip, 720p, Extend works only on a clip Vids made. Google AI
   Pro: about 500 seconds, 1080p, and Extend works on an uploaded video too.
3. Plan the story around the generations the account has. Do not plan a film the plan cannot make.

## The order of work

Run these steps in this order. Do not skip a step.

1. **Story first.** Write the story in one go: a logline, a storyboard of 8 to 12 shots, the
   narration line for each shot, and one character reference image. The storyboard prompt the
   author uses is in [links](references/links.md). For a seamless film, design **a single
   journey**: every location leads to the next, and the camera follows the character. Describe
   the environment early, before the character interacts with it: "a broken elevator on his left,
   a staircase ahead" makes the staircase exist before he must climb it. When a door opens,
   describe what is behind it in the same generation.
2. **Opening image.** Make the first frame before any video. Use Flow MCP plus Nano Banana in
   Google Flow, Gemini, ChatGPT, or the user's own artwork. Get it right: every later clip builds
   on this frame, so the character, lighting and style start here. Generate two and let the user
   pick.
3. **Clip 1.** `vids_generate_clip` with the image and a prompt for the full 10-second sequence:
   camera movement, the character's actions, and the sound. Then review it before you extend it:
   look at frames through the clip, look for a cut or a visual change, and listen to the audio.
4. **Extend loop.** Run Extract, Extend, Stitch until the film reaches its length:
   - **Extract** the last 10 seconds of the film so far.
   - **Extend** with `vids_extend_clip`; it accepts only 10 seconds of source.
   - **Stitch** the new footage onto the film, then remove the overlapping part.
   Repeat. One 15-second clip plus one extension gives a 25-second shot on a free account.
5. **Review after every generation.** Catch a problem before it carries into the next clip. Trim
   early when the character turns their back to the camera (the video trims generation 2 from 20
   to 17.5 seconds to keep the face visible in the frames sent forward).
6. **Finish the edit.** Voiceover with Kokoro TTS (a voice called Michael in the video) or a Vids
   voice (up to 2,500 characters at a time). Background music with Google Lyria. Keep the
   environmental sound of each clip. Set the audio levels for mobile playback. Add captions.
   Remove watermarks if the user asks and the account allows it.

## Three techniques for a consistent character

1. **Remind, the face lock.** When the character's face is not in the last 10 seconds, the model
   has no reference for it and invents the face again. Remind adds a brief close-up of the face
   into the reference footage before the generation, then removes that footage in the edit. Use
   it whenever the face leaves the frame before an extension.
2. **Environment before interaction.** Name the stairs, the door, the exit in the same prompt that
   brings the character into the place. A feature named only when it is needed appears from
   nowhere and breaks the continuity.
3. **Keep the good part, trim the defect.** If a clip is good until second 7 of 10, keep the first
   6 seconds and continue from there. Do not spend another generation to recreate footage that
   already works. This also moves the point where the story continues.

## Quality gates for this studio

Match the Video Loop rules in this Studio (`backend/asset_studio/video_loop.py`, tab **Video
Loop**): a shot reaches the director only after a fresh critic passes it, and every new version
starts from the last approved one. Before you deliver a film:

- Watch the full film once without stopping, for cuts and for audio.
- Check the face in every clip where the character speaks or turns to the camera.
- Check that the last frame of each clip matches the first frame of the next.
- Report the real numbers: clip count, film length, generations spent, and the shots that needed
  a trim or a second take.

## Link the result in the Studio

- Write the film folder as a Video Loop film (a `loop.json` with one shot per clip) so the
  **Video Loop** tab can show it and hold it to the critic gate.
- A skill is off until the user switches it on in **Settings -> Skills**. Do not assume this
  skill is enabled in another session: check `GET http://127.0.0.1:8777/api/skills` when the
  Studio is running.

## Things that go wrong

- **Clip cuts to a new scene.** The Extend prompt described a new place instead of a movement.
  Extend continues the footage it sees; write movement, not a location change.
- **The face changes.** Remind was not used, or a trim removed the last clear view of the face.
  Go back one clip and keep 2 more seconds of the face.
- **The prompt is ignored.** Vids caps a clip at 15 seconds. Split the action into two prompts
  instead of writing one longer one.
- **No allowance left.** Stop and tell the user the numbers from `vids_plan`. Do not retry a
  generation that the plan refuses.
