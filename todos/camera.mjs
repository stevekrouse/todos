let finishPrevious;

export async function takePhoto(dialog) {
  if (dialog.open) return null;
  // close() queues a close event. Release the previous session even when a
  // second capture starts before that event is delivered.
  finishPrevious?.();
  const video = dialog.querySelector('video');
  const status = dialog.querySelector('[role="status"]');
  const shutter = dialog.querySelector('[data-shutter]');
  const controller = new AbortController();
  const {signal} = controller;
  let stream;
  let resolve;
  const result = new Promise(done => { resolve = done; });

  function stopPreview() {
    stream?.getTracks().forEach(track => track.stop());
    stream = undefined;
    video.srcObject = null;
    shutter.disabled = true;
  }
  function finish(photo = null) {
    if (signal.aborted) return;
    controller.abort();
    stopPreview();
    finishPrevious = undefined;
    if (dialog.open) dialog.close();
    dialog.removeAttribute('data-preview');
    resolve(photo);
  }
  function fail(message) {
    if (signal.aborted || !dialog.open) return;
    stopPreview();
    dialog.removeAttribute('data-preview');
    status.textContent = message;
  }
  function ready() {
    if (stream && video.readyState >= 2 && video.videoWidth && video.videoHeight) {
      dialog.style.setProperty('--camera-ratio', String(video.videoWidth / video.videoHeight));
      dialog.setAttribute('data-preview', '');
      shutter.disabled = false;
      status.textContent = '';
    }
  }
  async function start() {
    if (!navigator.mediaDevices?.getUserMedia) {
      fail('Camera capture is unavailable in this browser.');
      return;
    }
    try {
      const acquired = await navigator.mediaDevices.getUserMedia({
        video: {facingMode: {ideal: 'environment'}, width: {ideal: 1920}},
        audio: false
      });
      if (signal.aborted || !dialog.open) {
        acquired.getTracks().forEach(track => track.stop());
        return;
      }
      stream = acquired;
      for (const track of stream.getVideoTracks())
        track.addEventListener('ended', () => fail('The camera disconnected.'), {signal});
      video.srcObject = stream;
      await video.play();
      if (!signal.aborted) ready();
    } catch (error) {
      const message = error.name === 'NotAllowedError' ? 'Allow camera access in your browser to take a photo.'
        : error.name === 'NotFoundError' ? 'No camera was found on this device.' : 'The camera could not be opened.';
      fail(message);
    }
  }
  async function capture() {
    if (!stream || shutter.disabled) return;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      canvas.getContext('2d').drawImage(video, 0, 0);
      stopPreview();
      const blob = await new Promise(done => canvas.toBlob(done, 'image/png'));
      if (!blob) throw new Error('Empty camera frame');
      if (dialog.open) finish(blob);
    } catch {
      fail('The photo could not be captured. Close the camera and try again.');
    }
  }

  shutter.disabled = true;
  status.textContent = 'Opening camera…';
  dialog.showModal();
  finishPrevious = finish;
  video.addEventListener('canplay', ready, {signal});
  video.addEventListener('resize', ready, {signal});
  video.addEventListener('error', () => fail('The camera preview is unavailable.'), {signal});
  shutter.addEventListener('click', capture, {signal});
  dialog.addEventListener('close', () => { if (!dialog.open) finish(); }, {signal});
  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const {left, right, top, bottom} = dialog.getBoundingClientRect();
    if (event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom) finish();
  }, {signal});
  window.addEventListener('pagehide', () => finish(), {signal});
  void start();
  return result;
}
