"""Local video generation over ComfyUI — Wan 2.2 TI2V-5B and MiniMax H3.

Both models run as native ComfyUI graphs on an 8 GB Turing card:

  * Wan 2.2 TI2V-5B (Apache-2.0) — GGUF Q4 diffusion model, umt5 encoder on the
    CPU, one model for text-to-video and image-to-video. 480p to 720p, 5 s.
  * MiniMax H3 pruned fl2va — GGUF Q3 diffusion model, Qwen3-VL encoder on the
    CPU, 4-8 step turbo LoRA. 360p to 480p on 8 GB, native audio.

Every shot is meant to go through image-to-video: one locked reference image per
character is what keeps faces stable across a series. Text-to-video exists for
establishing shots only.

The graphs are built here, not pasted, so the node names always match what the
installed ComfyUI reports and a missing model shows a clear message instead of a
red node.
"""
from __future__ import annotations

import json
import random
from pathlib import Path

from ...models import AssetType, ProviderKind, ProviderParam, StageType
from ...util import is_image, slugify
from ..base import JobContext, Provider
from ..comfy_common import (
    collect_outputs, comfy_available, comfy_base, fetch, run_workflow, upload_image,
)

# Presets: width, height, frames, fps. Vertical 9:16 is the shorts format;
# all sizes are multiples of 32 for H3 and of 16 for Wan.
_SIZE_PRESETS = {
    "vertical 480p (480x832)": (480, 832),
    "vertical 576p (576x1024)": (576, 1024),
    "vertical 720p (720x1280)": (720, 1280),
    "landscape 480p (832x480)": (832, 480),
    "landscape 720p (1280x720)": (1280, 720),
}

_NEG_WAN = ("bright colors, overexposed, static, blurred details, subtitles, "
            "style, artwork, painting, still, ugly, deformed, extra limbs, "
            "watermark, text")


def _frames(seconds: float, fps: int) -> int:
    """Wan needs 4n+1 frames; H3 needs (n*17)+5 style lengths, so both get a
    value snapped to the 4n+1 grid."""
    n = max(1, round(seconds * fps))
    return max(5, (n // 4) * 4 + 1)


def _h3_frames(seconds: float, fps: int) -> int:
    n = max(5, round(seconds * fps))
    return n + (5 - (n % 17)) % 17


# Words that describe the body. With a reference image these fight the image and
# change the character, so the provider warns when it sees them.
_BODY_WORDS = ("hair", "blouse", "dress", "shirt", "coat", "wearing", "dressed",
               "grey", "gray", "black", "white", "red", "blue", "beard", "eyes of",
               "age", "years old", "old woman", "old man")


def _clip_node(p: dict, clip_type: str) -> dict:
    """GGUF encoders need the ComfyUI-GGUF loader; the core loader reads safetensors."""
    if p["clip"].lower().endswith(".gguf"):
        return {"class_type": "CLIPLoaderGGUF", "inputs": {
            "clip_name": p["clip"], "type": clip_type,
            "device": p.get("clip_device", "cpu")}}
    return {"class_type": "CLIPLoader", "inputs": {
        "clip_name": p["clip"], "type": clip_type,
        "device": p.get("clip_device", "cpu")}}


def _wan_graph(p: dict) -> dict:
    w, h = int(p["width"]), int(p["height"])
    frames = int(p["frames"])
    # GGUF weights need the ComfyUI-GGUF loader; safetensors use the core one.
    loader = "UnetLoaderGGUF" if p["unet"].lower().endswith(".gguf") else "UNETLoader"
    loader_in = {"unet_name": p["unet"]}
    if loader == "UNETLoader":
        loader_in["weight_dtype"] = "default"
    return {
        "1": {"class_type": loader, "inputs": loader_in},
        "2": _clip_node(p, "wan"),
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": p["vae"]}},
        "4": {"class_type": "CLIPTextEncode", "inputs": {
            "text": p["prompt"], "clip": ["2", 0]}},
        "5": {"class_type": "CLIPTextEncode", "inputs": {
            "text": p["negative"], "clip": ["2", 0]}},
        "6": {"class_type": "Wan22ImageToVideoLatent", "inputs": {
            "vae": ["3", 0], "width": w, "height": h,
            "length": frames, "batch_size": 1}},
        "7": {"class_type": "KSampler", "inputs": {
            "model": ["1", 0], "seed": int(p["seed"]), "steps": int(p["steps"]),
            "cfg": float(p["cfg"]), "sampler_name": p["sampler"],
            "scheduler": "simple", "denoise": 1.0,
            "positive": ["4", 0], "negative": ["5", 0],
            "latent_image": ["6", 0]}},
        "8": {"class_type": "VAEDecode", "inputs": {
            "samples": ["7", 0], "vae": ["3", 0]}},
        "9": {"class_type": "CreateVideo", "inputs": {
            "images": ["8", 0], "fps": float(p["fps"])}},
        "10": {"class_type": "SaveVideo", "inputs": {
            "video": ["9", 0], "filename_prefix": p["prefix"],
            "format": "auto", "codec": "auto"}},
    }


def _wan_i2v_graph(p: dict) -> dict:
    """Same graph, but the first frame comes from the reference image. This is
    the consistency path: the face is fixed by the image, not by the prompt."""
    g = _wan_graph(p)
    g["11"] = {"class_type": "LoadImage", "inputs": {"image": p["image"]}}
    g["6"]["inputs"]["start_image"] = ["11", 0]
    return g


def _h3_graph(p: dict) -> dict:
    w, h = int(p["width"]), int(p["height"])
    frames = int(p["frames"])
    loader = "UnetLoaderGGUF" if p["unet"].lower().endswith(".gguf") else "UNETLoader"
    loader_in = {"unet_name": p["unet"]}
    if loader == "UNETLoader":
        loader_in["weight_dtype"] = "default"
    return {
        "1": {"class_type": loader, "inputs": loader_in},
        "2": _clip_node(p, "minimax"),
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": p["vae"]}},
        "4": {"class_type": "LoraLoaderModelOnly", "inputs": {
            "model": ["1", 0], "lora_name": p["lora"], "strength_model": float(p["lora_strength"])}},
        "5": {"class_type": "MiniMaxH3SigmaShift", "inputs": {
            "model": ["4", 0], "shift_video": float(p["shift_video"]), "shift_audio": float(p["shift_audio"])}},
        "6": {"class_type": "MiniMaxH3ImageToVideo", "inputs": {
            "clip": ["2", 0], "vae": ["3", 0], "prompt": p["prompt"],
            "width": w, "height": h, "length": frames}},
        "7": {"class_type": "RandomNoise", "inputs": {"noise_seed": int(p["seed"]), "add_noise": True}},
        "8": {"class_type": "KSamplerSelect", "inputs": {"sampler_name": "res_multistep"}},
        "9": {"class_type": "BasicScheduler", "inputs": {
            "model": ["5", 0], "scheduler": "simple",
            "steps": int(p["steps"]), "denoise": 1.0}},
        "10": {"class_type": "BasicGuider", "inputs": {
            "model": ["5", 0], "conditioning": ["6", 0]}},
        "11": {"class_type": "SamplerCustomAdvanced", "inputs": {
            "noise": ["7", 0], "guider": ["10", 0], "sampler": ["8", 0],
            "sigmas": ["9", 0], "latent_image": ["6", 1]}},
        "12": {"class_type": "VAEDecode", "inputs": {"samples": ["11", 0], "vae": ["3", 0]}},
        "13": {"class_type": "CreateVideo", "inputs": {
            "images": ["12", 0], "fps": float(p["fps"])}},
        "14": {"class_type": "SaveVideo", "inputs": {
            "video": ["13", 0], "filename_prefix": p["prefix"],
            "format": "auto", "codec": "auto"}},
    }


def _h3_i2v_graph(p: dict) -> dict:
    g = _h3_graph(p)
    g["15"] = {"class_type": "LoadImage", "inputs": {"image": p["image"]}}
    g["6"]["inputs"]["first_frame"] = ["15", 0]
    return g


class LocalVideoProvider(Provider):
    id = "local-video"
    name = "Local video (Wan 2.2 / MiniMax H3)"
    stage = StageType.video2d
    kind = ProviderKind.local
    requires_key = False
    description = (
        "Generate short-drama shots on your own GPU. Wan 2.2 TI2V-5B (Apache-2.0, "
        "480p-720p, image-to-video for character lock) or MiniMax H3 pruned "
        "(360p-480p with native audio, non-commercial licence in some regions). "
        "Every shot is 5 s; stitch shots in an editor.")
    license_note = ("Wan 2.2: Apache-2.0, commercial use allowed. MiniMax H3: "
                    "territory-limited community licence — not for the US, EU, UK or South Korea.")
    commercial_ok = True
    cost_hint = "free (local GPU)"
    homepage = "https://docs.comfy.org/tutorials/video/wan/wan2_2"
    params = [
        ProviderParam(name="model", label="Model", type="select",
                      options=["Wan 2.2 TI2V-5B", "MiniMax H3 (pruned)"],
                      default="Wan 2.2 TI2V-5B", group="Model",
                      description="Wan is faster and commercially clean. H3 makes native audio at lower resolution."),
        ProviderParam(name="prompt", label="Shot prompt", type="text", default="", group="Shot",
                      description=("Describe ONLY the action and the camera when you supply a reference image. "
                                   "Example: 'She lifts her eyes to the camera and holds the look, subtle breathing'. "
                                   "Do NOT describe hair, clothes or age — that overrides the reference and changes "
                                   "the character. Keep the motion small: big actions break hands.")),
        ProviderParam(name="negative", label="Negative (Wan only)", type="text", default=_NEG_WAN, group="Shot"),
        ProviderParam(name="size", label="Size", type="select", options=list(_SIZE_PRESETS),
                      default="vertical 576p (576x1024)", group="Shot",
                      description=("Vertical 9:16 for Shorts and TikTok. 480p is a draft; 576p keeps the face "
                                   "clean at about 2x the time.")),
        ProviderParam(name="seconds", label="Length (seconds)", type="float", default=5.0,
                      min=1.0, max=10.0, step=0.5, group="Shot"),
        ProviderParam(name="fps", label="FPS", type="int", default=24, min=8, max=30, group="Shot"),
        ProviderParam(name="steps", label="Steps", type="int", default=8, min=1, max=50, group="Quality",
                      description="Wan without a speed LoRA needs 20+. With turbo weights 4-8 is enough."),
        ProviderParam(name="cfg", label="CFG (Wan)", type="float", default=5.0, min=1.0, max=10.0, step=0.5, group="Quality"),
        ProviderParam(name="shift_video", label="H3 video shift", type="float", default=12.0, min=1.0, max=30.0, step=0.5, group="Quality"),
        ProviderParam(name="shift_audio", label="H3 audio shift", type="float", default=3.0, min=1.0, max=30.0, step=0.5, group="Quality"),
        ProviderParam(name="lora_strength", label="H3 turbo strength", type="float", default=1.0, min=0.0, max=2.0, step=0.05, group="Quality"),
        ProviderParam(name="sampler", label="Sampler (Wan)", type="select",
                      options=["uni_pc", "euler", "dpmpp_2m", "res_multistep"],
                      default="uni_pc", group="Quality"),
        ProviderParam(name="seed", label="Seed (-1 = random)", type="seed", default=-1, group="Quality",
                      description="Keep one seed per character for repeatable faces."),
        ProviderParam(name="unet", label="(advanced) diffusion file", type="string", default="", group="Advanced",
                      description="Leave blank to use the default file for the chosen model."),
        ProviderParam(name="clip", label="(advanced) text encoder file", type="string", default="", group="Advanced"),
        ProviderParam(name="vae", label="(advanced) VAE file", type="string", default="", group="Advanced"),
        ProviderParam(name="lora", label="(advanced) H3 LoRA file", type="string", default="", group="Advanced"),
    ]

    # --- file defaults ------------------------------------------------------
    _DEFAULTS = {
        "Wan 2.2 TI2V-5B": {
            "unet": "Wan2.2-TI2V-5B-Q4_K_M.gguf",
            "clip": "umt5_xxl_fp8_e4m3fn_scaled.safetensors",
            "vae": "wan2.2_vae.safetensors",
        },
        "MiniMax H3 (pruned)": {
            # ComfyUI-GGUF has no MiniMax H3 architecture, so H3 must use safetensors.
            # w6a8 is the smallest build (14.9 GB); the int8 encoder stays on the CPU.
            "unet": "minimax_h3_fl2va_pruned_w6a8.safetensors",
            "clip": "qwen3vl_32b_minimax_h3_int8_convrot.safetensors",
            "vae": "minimax_h3_video_vae_fp16.safetensors",
        },
    }
    _H3_LORA = "minimax_h3_turbo_fusion_8step_lite_r32.safetensors"

    # --- availability -------------------------------------------------------
    def is_available(self) -> tuple[bool, str]:
        ok, why = comfy_available(comfy_base())
        if not ok:
            return False, why
        try:
            import httpx

            r = httpx.get(f"{comfy_base()}/object_info", timeout=8.0)
            nodes = r.json()
        except Exception as e:  # noqa: BLE001
            return False, f"ComfyUI did not answer: {e}"
        missing = [n for n in ("Wan22ImageToVideoLatent", "MiniMaxH3ImageToVideo")
                   if n not in nodes]
        if len(missing) == 2:
            return False, ("This ComfyUI is too old for Wan 2.2 / MiniMax H3. "
                           "Update ComfyUI to v0.47 or newer.")
        return True, ""

    def _check_files(self, model: str, files: dict) -> None:
        """Fail early with a clear message instead of a red node in ComfyUI."""
        try:
            import httpx

            info = httpx.get(f"{comfy_base()}/object_info", timeout=8.0).json()
        except Exception:
            return
        unet_node = "UnetLoaderGGUF" if files["unet"].lower().endswith(".gguf") else "UNETLoader"
        clip_node = "CLIPLoaderGGUF" if files["clip"].lower().endswith(".gguf") else "CLIPLoader"
        checks = [(unet_node, "unet_name", files["unet"]),
                  (clip_node, "clip_name", files["clip"]),
                  ("VAELoader", "vae_name", files["vae"])]
        if model.startswith("MiniMax"):
            checks.append(("LoraLoaderModelOnly", "lora_name", files["lora"]))
        for node, field, want in checks:
            spec = (((info.get(node) or {}).get("input") or {}).get("required") or {}).get(field)
            opts = spec[0] if isinstance(spec, list) and spec else []
            if isinstance(opts, list) and opts and want not in opts:
                raise RuntimeError(
                    f"ComfyUI cannot see '{want}'. Put the file in its folder, then use "
                    f"ComfyUI → Refresh. Available: {', '.join(map(str, opts[:6]))}")

    def run(self, ctx: JobContext) -> list:
        import httpx

        base = comfy_base(ctx)
        model = str(ctx.param("model", "Wan 2.2 TI2V-5B"))
        defaults = self._DEFAULTS.get(model, self._DEFAULTS["Wan 2.2 TI2V-5B"])
        files = {k: (str(ctx.param(k, "")).strip() or v) for k, v in defaults.items()}
        if model.startswith("MiniMax"):
            files["lora"] = str(ctx.param("lora", "")).strip() or self._H3_LORA

        prompt = str(ctx.param("prompt", "")).strip()
        if not prompt:
            raise RuntimeError("Write a shot prompt first.")

        w, h = _SIZE_PRESETS.get(str(ctx.param("size", "vertical 480p (480x832)")),
                                 (480, 832))
        seconds = float(ctx.param("seconds", 5.0))
        fps = int(ctx.param("fps", 24))
        seed = int(ctx.param("seed", -1))
        if seed < 0:
            seed = random.randint(0, 2**31 - 1)

        if model.startswith("MiniMax"):
            # H3 latent sizes are multiples of 32 and its 8 GB canvas is ~0.4 MP.
            w, h = max(256, (w // 32) * 32), max(256, (h // 32) * 32)
            frames = _h3_frames(seconds, fps)
        else:
            w, h = (w // 16) * 16, (h // 16) * 16
            frames = _frames(seconds, fps)

        p = {
            "prompt": prompt,
            "negative": str(ctx.param("negative", _NEG_WAN)),
            "width": w, "height": h, "frames": frames, "fps": fps, "seed": seed,
            "steps": int(ctx.param("steps", 8)),
            # Wan's umt5 encoder is 6.3 GB and is released before sampling, so it can
            # load on the GPU. H3's Qwen3-VL encoder is 12 GB and must stay on the CPU:
            # on 8 GB it would either fail or push the diffusion model back to RAM.
            "clip_device": "cpu" if model.startswith("MiniMax") else "default",
            "cfg": float(ctx.param("cfg", 5.0)),
            "sampler": str(ctx.param("sampler", "uni_pc")),
            "shift_video": float(ctx.param("shift_video", 12.0)),
            "shift_audio": float(ctx.param("shift_audio", 3.0)),
            "lora_strength": float(ctx.param("lora_strength", 1.0)),
            "prefix": "assetstudio/" + (slugify(prompt)[:40] or "shot"),
            **files,
        }

        self._check_files(model, files)

        ctx.progress(0.03, "preparing the shot", known=False)
        with httpx.Client(timeout=120.0) as http:
            img = ctx.first_image()
            if img:
                try:
                    p["image"] = upload_image(http, base, img)
                    ctx.log(f"reference image: {p['image']}")
                    hits = [w for w in _BODY_WORDS if w in prompt.lower()]
                    if hits:
                        ctx.log("WARNING: the prompt describes the body (" + ", ".join(hits[:5]) +
                                "). With a reference image that changes the character. "
                                "Describe only the action and the camera.")
                except Exception as e:  # noqa: BLE001
                    ctx.log(f"image upload failed, falling back to text-to-video: {e}")
                    p.pop("image", None)
            else:
                ctx.log("no reference image — text-to-video. Faces drift more without one.")

            is_h3 = model.startswith("MiniMax")
            if p.get("image"):
                graph = _h3_i2v_graph(p) if is_h3 else _wan_i2v_graph(p)
            else:
                graph = _h3_graph(p) if is_h3 else _wan_graph(p)

            ctx.progress(0.08, "sending the graph to ComfyUI", known=False)
            # Seconds per step measured on 8 GB cards: Wan 5B ~7 s, H3 ~15 s.
            per_step = 15.0 if model.startswith("MiniMax") else 7.0
            timeout = 900.0 + per_step * max(1, p["steps"]) * 4
            entry = run_workflow(http, base, graph, ctx, timeout=timeout)
            videos, _files = collect_outputs(entry)
            all_files = []
            for _nid, out in (entry.get("outputs") or {}).items():
                for _k, items in (out or {}).items():
                    if isinstance(items, list):
                        all_files += [it for it in items
                                      if isinstance(it, dict) and str(it.get("filename", "")).lower().endswith((".mp4", ".webm", ".mov", ".mkv"))]
            picked = videos or all_files
            if not picked:
                raise RuntimeError("ComfyUI finished but produced no video file. "
                                   "The graph must end in SaveVideo.")
            ctx.progress(0.94, "downloading the clip", known=False)
            data = fetch(http, base, picked[-1])

        out = ctx.out_path(f"{slugify(prompt) or 'shot'}_{seed}.mp4")
        out.write_bytes(data)
        ctx.progress(1.0, "done")
        return [ctx.make_asset(
            path=out, type=AssetType.video, prompt=prompt, seed=seed,
            meta={"engine": "comfyui", "model": model, "server": base,
                  "width": p["width"], "height": p["height"],
                  "fps": p["fps"], "frames": p["frames"], "steps": p["steps"],
                  "image_to_video": bool(img)})]
