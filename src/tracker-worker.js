// Hand tracking off the page's thread: waiting for the model never stalls
// drawing, sound or input. Classic worker, because MediaPipe loads its wasm
// with importScripts.
let landmarker;

onmessage = async ({ data }) => {
  if (data.init) {
    try {
      const { FilesetResolver, HandLandmarker } = await import(`${data.init.cdn}/vision_bundle.mjs`);
      const files = await FilesetResolver.forVisionTasks(`${data.init.cdn}/wasm`);
      const create = delegate => HandLandmarker.createFromOptions(files, {
        baseOptions: { modelAssetPath: data.init.model, delegate }, runningMode: 'VIDEO', numHands: 2,
        // Below the default 0.5, so fast, blurred or dim hands aren't dropped.
        minHandDetectionConfidence: 0.3, minHandPresenceConfidence: 0.3, minTrackingConfidence: 0.3,
      });
      try { landmarker = await create('GPU'); }
      catch (err) { console.warn('GPU tracking unavailable, using CPU', err); landmarker = await create('CPU'); }
      postMessage({ ready: true });
    } catch (err) { postMessage({ failed: err.message }); }
    return;
  }
  // Always answer, or the page would wait for this frame forever.
  let landmarks = null;
  try { landmarks = landmarker.detectForVideo(data.frame, data.t).landmarks; }
  catch (err) { console.error('Tracking a frame failed', err); }
  finally { data.frame.close(); }
  postMessage({ landmarks, t: data.t });
};
