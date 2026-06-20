# Asset Studio

A **local-first desktop studio** for making 2D + 3D game assets for HTML5 (Poki) games.
Pick a **free/local model or a paid API per stage**, watch **live previews + progress %, ETA, current
step**, see **GPU/VRAM/CPU/RAM/disk** in a persistent status bar, and drive the whole thing
**headless from an AI agent** (CLI + local HTTP/WebSocket API + MCP).

> Works out of the box with **no API keys and no GPU** (procedural fallbacks keep every pipeline
> runnable). Add keys or point at your local model servers to unlock the heavy backends.

---

## What it does

| Stage | Free / Local | Paid API |
|---|---|---|
| **2D image** | ComfyUI (SDXL/Flux/Qwen), local Diffusers, **Procedural (no-key)** | nanobanana (Gemini 2.5 Flash Image), OpenAI gpt-image-1 |
| **2D processing** | Background removal (rembg), Upscale (Real-ESRGAN), Sprite slicer, Atlas pack, PNG→WebP | — |
| **3D generation** | TRELLIS / TRELLIS2, Hunyuan3D-2, **Procedural mesh (no-key)** | Tripo, Meshy |
| **Texturing** | TRELLIS2 projection (ComfyUI), Hunyuan paint | Tripo, Meshy |
| **Rigging** | Blender headless (auto-weights/Rigify), UniRig | Tripo auto-rig, Mixamo (manual handoff) |
| **Optimize** | gltf-transform (Draco + KTX2), web size budget | — |
| **QA** | **Headless turntable render** (montage PNG + GIF, no GPU) | — |

Every provider is **swappable from a dropdown** with a **free⇄API toggle**, and you can **add a brand-new
AI from the Settings tab** (a generic HTTP provider: endpoint + templated request + response mapping).

### UI tabs
Dashboard · 2D Studio · 3D Studio · Texture · Rig & Animate · **Pipeline** (chain stages one-click) ·
**Catalog/Library** · **Jobs/Queue** · **Compare** (A/B two providers) · **Settings/Providers**.

Every job shows its output (preview, file type, size/poly-count, save path, cost) and live % progress.
The **Catalog** stores every asset with preview, tags, target game, provider+prompt+seed, file info,
**license / commercial-use flag**, and cost — so nothing un-licensable ships in a monetized game.

### Agent loop
The AI can **generate → see the output (image / turntable) → judge it → re-prompt or switch provider**
automatically, and run **Compare** to pick the better of two backends. Judging uses a vision API
(OpenAI/Gemini) when a key is present, otherwise a built-in deterministic heuristic.

---

## Quick start

Prereqs: **Python 3.10+**, **Node 18+**, and (optional) an **NVIDIA GPU** for local models.

```powershell
# 1. one-time setup (creates backend venv + installs deps, npm install)
./setup.ps1

# 2. run the desktop app (starts backend + Vite + Electron)
./start.ps1
```

Or run the pieces yourself:

```powershell
# backend (REST + WebSocket on http://127.0.0.1:8777)
cd backend
./.venv/Scripts/python.exe -m asset_studio.main

# frontend (dev server on http://localhost:5173, proxies to the backend)
cd frontend
npm run dev          # then open http://localhost:5173
# or: npm run app    # launches Electron pointing at the dev server
```

Production build (Electron loads the FastAPI-served SPA, single origin):

```powershell
cd frontend && npm run build      # outputs frontend/dist (served by the backend)
cd ../backend && ./.venv/Scripts/python.exe -m asset_studio.main
# open http://127.0.0.1:8777  (or run Electron: cd frontend && npm run electron)
```

---

## Enabling the heavy backends

Everything degrades gracefully — unavailable providers show **exactly what to do** in the UI.

| Backend | How to enable |
|---|---|
| **nanobanana / OpenAI / Tripo / Meshy** | Settings → API Keys → paste your key (stored in the OS keychain) |
| **ComfyUI** (SDXL/Flux/Qwen, TRELLIS2 texture) | Run ComfyUI; set `tools.comfyui_url` in Settings (default `http://127.0.0.1:8188`) |
| **TRELLIS / Hunyuan3D** | Run the model server; set `tools.trellis_url` / `tools.hunyuan_url` |
| **Local Diffusers** | `pip install -r backend/requirements-optional.txt` + torch (CUDA) |
| **rembg (better BG removal)** | `pip install rembg onnxruntime` (otherwise a border-flood fallback is used) |
| **Real-ESRGAN** | `pip install realesrgan basicsr` (otherwise Lanczos upscaling is used) |
| **Blender auto-rig** | Install Blender; set `tools.blender_path` |
| **gltf-transform (Draco/KTX2)** | `npm i -g @gltf-transform/cli` (otherwise a no-compression passthrough is used) |
| **Mixamo** | Manual: upload at mixamo.com, download the rigged FBX, re-import |

---

## Headless control (for AI agents)

**CLI** (everything the GUI can do):

```powershell
cd backend
./.venv/Scripts/python.exe -m asset_studio.cli providers --stage gen3d
./.venv/Scripts/python.exe -m asset_studio.cli gen image2d placeholder-image -p prompt="a brass key" -p seed=7
./.venv/Scripts/python.exe -m asset_studio.cli agent gen3d --prompt "low-poly barrel" --max-iter 3
./.venv/Scripts/python.exe -m asset_studio.cli compare image2d --prompt "coin" --a placeholder-image --b nanobanana
./.venv/Scripts/python.exe -m asset_studio.cli qa <asset_id>           # render a turntable
./.venv/Scripts/python.exe -m asset_studio.cli pipeline pipeline.json
```

**HTTP / WebSocket API** — interactive docs at `http://127.0.0.1:8777/docs`; live events on `ws://127.0.0.1:8777/ws`.

**MCP server** (Claude Desktop, etc.) — `pip install mcp`, then run `python -m asset_studio.mcp_server`.
Exposes `generate`, `list_providers`, `run_pipeline`, `run_agent`, `compare`, `qa_turntable`,
`list_assets`, `get_asset`, `system_stats`. See [docs/MCP.md](docs/MCP.md).

---

## Architecture

Python **FastAPI** backend (job queue + WebSocket progress + SQLite catalog + OS-keychain secrets +
nvidia-smi/psutil stats + provider adapters) drives ComfyUI / TRELLIS / Hunyuan / Blender / cloud APIs.
**React + TypeScript + Tailwind** UI in **Electron**. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
and [docs/ADDING_PROVIDERS.md](docs/ADDING_PROVIDERS.md).

```
backend/asset_studio/   FastAPI app, queue, providers/*, agent/, render/, cli.py, mcp_server.py
frontend/src/           React UI (pages/, components/, api/, store/)
data/                   catalog.db, generated assets, job working dirs  (gitignored)
```

## License & commercial use
Asset Studio is your tooling; **the licensing of generated content depends on the model/provider you
choose.** The Catalog tracks a `commercial_ok` flag per asset and the Dashboard warns when
non-commercial assets exist, so you can keep a monetized (Poki) build clean. Always verify each
provider's terms before shipping.
