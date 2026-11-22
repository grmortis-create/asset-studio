// KTX2 TEXTURES IN THE STUDIO'S VIEWPORTS.
//
// A game's export often packs its textures as KTX2 (KHR_texture_basisu). The game sets up a
// KTX2Loader at startup; the Studio's viewports did not, so such a model threw "setKTX2Loader must
// be called before loading KTX2 textures" and the run opened to nothing. The loader comes from the
// same endpoint as the GLTFLoader, bound to the SAME three module, and its transcoder from
// /api/engine/basis/. One per renderer, because detectSupport() asks that renderer what it can do.

const perRenderer = new WeakMap<object, Promise<any | null>>();

/** The KTX2Loader URL beside a GLTFLoader URL: same project, same three, another file. */
function ktx2Url(gltfLoaderUrl: string): string {
  const u = gltfLoaderUrl || "/api/engine/loader";
  if (/[?&]name=/.test(u)) return u.replace(/([?&])name=[^&]*/, "$1name=KTX2Loader.js");
  return u + (u.includes("?") ? "&" : "?project=&") + "name=KTX2Loader.js";
}

/** A KTX2Loader ready for this renderer, or null when it cannot be had (an old three without the
 *  names the loader imports, no renderer). Null is not an error: only KTX2 models need it. */
export function ktx2LoaderFor(gltfLoaderUrl: string, renderer: any): Promise<any | null> {
  if (!renderer || typeof renderer !== "object") return Promise.resolve(null);
  let p = perRenderer.get(renderer);
  if (!p) {
    p = (async () => {
      try {
        const mod: any = await import(/* @vite-ignore */ ktx2Url(gltfLoaderUrl));
        const K = mod.KTX2Loader;
        if (!K) return null;
        const k = new K().setTranscoderPath("/api/engine/basis/");
        k.detectSupport(renderer);
        return k;
      } catch {
        return null;
      }
    })();
    perRenderer.set(renderer, p);
  }
  return p;
}
