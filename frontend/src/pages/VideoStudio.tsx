import StageRunner from "../components/StageRunner";

/** Short-drama shots: Wan 2.2 / MiniMax H3 on the local GPU.
 *  Feed a locked character image per shot — that is what holds the face
 *  across a series. Leave the input empty only for establishing shots. */
export default function VideoStudio() {
  return (
    <StageRunner
      stage="video2d"
      title="Video Studio"
      subtitle="Text or image → 5 s shot on the local GPU (Wan 2.2 / MiniMax H3). Add a character image for a stable face."
      inputType="image"
    />
  );
}
