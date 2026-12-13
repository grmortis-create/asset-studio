# Links from the video

## Primary

- **Vids MCP (free, open source):** https://github.com/GTAI-1/vids-mcp
- **The video:** https://www.youtube.com/watch?v=LekpL-4Nh2c
  ("Claude Code Made This Entire AI Film in Google Vids (Free Plugin)", Guney Topcu | AI Made
  Easy, uploaded 2026-12-04)

## From the video description

- **ChatGPT storyboard prompt (Builders Club, free):**
  https://growsembly.com/builders/classroom/resources/u13hhOSgn7GN
- **Next video — "Automate AI Videos in Google Flow for Free":** https://youtu.be/dGY6gniNLTc

## Tool links named in the video

- **Flow MCP** — the author's other tool; not linked in the description. The video names it at
  03:11. Search the author's channel if the user wants it.
- **Google Vids:** https://vids.google.com
- **Google Flow:** https://labs.google/flow
- **Vids MCP install prompt** (from its README): paste this into Claude Code, Codex or Antigravity:

  > Set up Vids MCP from https://github.com/GTAI-1/vids-mcp for me. Install anything it needs
  > that I don't have (Node.js 20 or newer, Google Chrome and FFmpeg), put it in my home folder,
  > build it, and connect it to yourself as an MCP server named "vids", for every folder. Then
  > tell me to restart you.

- **Manual install** (from the README):

  ```
  git clone https://github.com/GTAI-1/vids-mcp.git ~/vids-mcp
  cd ~/vids-mcp
  npm install
  npm run build
  claude mcp add --scope user vids -- node ~/vids-mcp/dist/index.js
  ```

## Installed on this PC (2026-12-08)

- Location: `%USERPROFILE%\vids-mcp`, built with Node 24 and `npm run build`.
- Connected to Claude Code as the user-scope MCP server **`vids`**; it answers on all 30 tools.
- Chat and companion agents on EVERY engine (Claude, Kimi, Qwen, River, any provider added in
  Settings -> Models) get it: the Studio syncs the user-scope servers into each engine's own
  Claude home at session start. Codex gets them as `-c mcp_servers.<name>=...` (TOML), Gemini and
  Antigravity through their own `mcpServers` config file.
- The browser profile is `~/.flow-mcp/chrome-profile` (shared with Flow MCP). Sign in to every
  Google account you want to use there, then switch with `vids_account` (email, name, or index).

## Chapters

| Time | Chapter |
| --- | --- |
| 00:00 | 104-second continuous AI film made with Claude Code |
| 00:31 | Free Vids MCP setup (Claude Code, Antigravity and Codex) |
| 01:29 | Storyboarding with ChatGPT and handoff to Claude Code |
| 02:54 | How to plan a seamless single-shot AI film |
| 03:30 | Generating the opening frame free (Flow MCP and Nano Banana) |
| 04:11 | Animating clip 1 and auto-reviewing frames in Google Vids |
| 05:02 | Bypassing Google Vids' 10-second Extend limit automatically |
| 06:23 | 3 tricks for consistent AI characters ("Remind" and smart trims) |
| 08:12 | Auto-editing: Kokoro TTS voiceover, Google Lyria music and captions |
| 08:55 | Full 104-second continuous AI short film ("Rivet") |
| 10:39 | Extra Vids MCP features, free GitHub link and next steps |
