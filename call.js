(() => {
  const $ = (selector) => document.querySelector(selector);
  const code = new URLSearchParams(location.search).get('code')?.toUpperCase() || '';
  const peerId = sessionStorage.getItem('lezchat_peer') || crypto.randomUUID().replaceAll('-', '');
  sessionStorage.setItem('lezchat_peer', peerId);
  const dialog = $('#call-dialog');
  const status = $('#call-status');
  const incoming = $('#incoming-call');
  const actions = $('#call-actions');
  const localVideo = $('#local-video');
  const remoteVideo = $('#remote-video');
  const micSelect = $('#mic-select');
  const cameraSelect = $('#camera-select');
  let pc = null;
  let localStream = null;
  let activeCall = '';
  let remotePeer = '';
  let pendingOffer = null;
  let signalCursor = 0;
  let signalBusy = false;
  let muted = false;
  let cameraOff = false;
  let screenStream = null;
  let screenTrack = null;
  let iceServers = [{
    urls: 'stun:stun.l.google.com:19302'
  }];
  let localIceReady = false;
  const localIceBuffer = [];
  const remoteIceQueue = [];

  function setStatus(text) {
    status.textContent = text;
  }

  function showDialog() {
    dialog.classList.remove('hidden');
    dialog.classList.add('flex');
  }

  function hideDialog() {
    dialog.classList.add('hidden');
    dialog.classList.remove('flex');
  }

  function makeId() {
    return crypto.randomUUID().replaceAll('-', '');
  }

  async function api(action, body = {}) {
    const response = await fetch('/api', {
      method: 'POST',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        action,
        code,
        ...body
      })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'The call service is unavailable.');
    return data;
  }

  async function sendSignal(type, payload = {}, target = '', id = activeCall) {
    return api('signal', {
      callId: id,
      senderId: peerId,
      targetId: target,
      type,
      payload
    });
  }

  async function loadIceServers() {
    try {
      const response = await fetch(`/api?action=ice-config&code=${encodeURIComponent(code)}`, {
        cache: 'no-store'
      });
      const data = await response.json();
      if (response.ok && Array.isArray(data.iceServers) && data.iceServers.length) {
        iceServers = data.iceServers;
      }
    } catch {}
  }

  async function fillDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    const devices = await navigator.mediaDevices.enumerateDevices();
    const fill = (select, kind, chosen) => {
      select.replaceChildren();
      devices.filter((device) => device.kind === kind).forEach((device, i) => {
        const option = document.createElement('option');
        option.value = device.deviceId;
        option.textContent = device.label || `${kind === 'audioinput' ? 'Microphone' : 'Camera'} ${i + 1}`;
        select.append(option);
      });
      if (chosen) select.value = chosen;
    };
    fill(micSelect, 'audioinput', localStream?.getAudioTracks()[0]?.getSettings().deviceId);
    fill(cameraSelect, 'videoinput', localStream?.getVideoTracks()[0]?.getSettings().deviceId);
  }

  async function getMedia(device = {}) {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Video calls need HTTPS and browser camera/microphone support.');
    const audio = device.audio === false ? false : device.audio ? {
      deviceId: {
        exact: device.audio
      }
    } : true;
    const video = device.video === false ? false : device.video ? {
      deviceId: {
        exact: device.video
      }
    } : {
      width: {
        ideal: 1280
      },
      height: {
        ideal: 720
      },
      frameRate: {
        ideal: 30,
        max: 30
      }
    };
    return navigator.mediaDevices.getUserMedia({
      audio,
      video
    });
  }

  function closePeer() {
    if (pc) {
      pc.onicecandidate = null;
      pc.ontrack = null;
      pc.onconnectionstatechange = null;
      pc.close();
    }
    pc = null;
    remoteVideo.srcObject = null;
    localIceReady = false;
    localIceBuffer.length = 0;
  }

  async function flushRemoteIce(callId) {
    const queued = remoteIceQueue.splice(0);
    for (const item of queued) {
      if (item.callId !== callId) {
        remoteIceQueue.push(item);
        continue;
      }
      try {
        await pc.addIceCandidate(item.candidate);
      } catch (error) {
        console.warn('Could not add queued ICE candidate', error);
      }
    }
  }

  async function publishLocalIce() {
    localIceReady = true;
    for (const candidate of localIceBuffer.splice(0)) {
      sendSignal('ice', {
        candidate
      }, remotePeer, activeCall).catch(() => {});
    }
  }

  async function preparePeer(remoteId) {
    closePeer();
    remotePeer = remoteId;
    pc = new RTCPeerConnection({
      iceServers
    });
    localStream.getTracks().forEach((track) => pc.addTrack(track, localStream));
    pc.onicecandidate = (event) => {
      if (!event.candidate || !activeCall) return;
      const candidate = event.candidate.toJSON();
      if (!localIceReady) localIceBuffer.push(candidate);
      else sendSignal('ice', {
        candidate
      }, remotePeer, activeCall).catch(() => {});
    };
    pc.ontrack = (event) => {
      if (event.streams[0]) remoteVideo.srcObject = event.streams[0];
      remoteVideo.play().catch(() => {});
      setStatus('Connected · audio and video are live');
      $('#call-indicator').textContent = 'In call';
    };
    pc.onconnectionstatechange = () => {
      if (!pc) return;
      if (pc.connectionState === 'connected') {
        setStatus('Connected · audio and video are live');
        $('#call-indicator').textContent = 'In call';
      } else if (pc.connectionState === 'connecting') {
        setStatus('Connecting directly to the other person…');
      } else if (pc.connectionState === 'failed') {
        setStatus('Could not connect. Configure a TURN relay in Vercel to support restrictive networks.');
        $('#call-indicator').textContent = 'Connection failed';
      } else if (pc.connectionState === 'disconnected') {
        setStatus('Connection interrupted · attempting to reconnect…');
      }
    };
  }

  function releaseMedia() {
    if (screenStream) screenStream.getTracks().forEach((track) => track.stop());
    screenStream = null;
    screenTrack = null;
    if (localStream) localStream.getTracks().forEach((track) => track.stop());
    localStream = null;
    localVideo.srcObject = null;
  }

  function resetCall() {
    closePeer();
    releaseMedia();
    activeCall = '';
    remotePeer = '';
    pendingOffer = null;
    remoteIceQueue.length = 0;
    muted = false;
    cameraOff = false;
    $('#mute-call').textContent = 'Mute mic';
    $('#camera-call').textContent = 'Turn camera off';
    $('#share-screen').textContent = 'Share screen';
    $('#call-indicator').textContent = 'Ready';
    incoming.classList.add('hidden');
    actions.classList.remove('hidden');
    hideDialog();
  }

  async function startCall() {
    try {
      activeCall = makeId();
      showDialog();
      setStatus('Connecting to the call service…');
      await loadIceServers();
      setStatus('Requesting camera and microphone access…');
      localStream = await getMedia();
      localVideo.srcObject = localStream;
      await fillDevices();
      await preparePeer('');
      await pc.setLocalDescription(await pc.createOffer());
      await sendSignal('offer', {
        sdp: pc.localDescription,
        name: window.lezChatName || 'A room guest'
      }, '', activeCall);
      await publishLocalIce();
      setStatus('Calling this room · your guest will see an invitation.');
      actions.classList.remove('hidden');
      window.setTimeout(() => {
        if (activeCall && !remotePeer) {
          sendSignal('hangup', {}, '', activeCall).catch(() => {});
          setStatus('No answer yet.');
          window.setTimeout(resetCall, 3000);
        }
      }, 90000);
    } catch (error) {
      setStatus(error.message || 'Could not start the call. Check camera and microphone permissions.');
      $('#call-indicator').textContent = 'Could not connect';
      window.setTimeout(resetCall, 3500);
    }
  }

  async function answerCall() {
    if (!pendingOffer) return;
    const offer = pendingOffer;
    try {
      activeCall = offer.callId;
      remotePeer = offer.senderId;
      incoming.classList.add('hidden');
      setStatus('Requesting camera and microphone access…');
      await loadIceServers();
      localStream = await getMedia();
      localVideo.srcObject = localStream;
      await fillDevices();
      await preparePeer(remotePeer);
      await pc.setRemoteDescription(offer.payload.sdp);
      await flushRemoteIce(activeCall);
      await pc.setLocalDescription(await pc.createAnswer());
      await sendSignal('answer', {
        sdp: pc.localDescription
      }, remotePeer);
      await publishLocalIce();
      setStatus('Joining the call…');
      pendingOffer = null;
    } catch (error) {
      setStatus(error.message || 'Could not answer. Check camera and microphone permissions.');
      sendSignal('reject', {}, remotePeer, activeCall).catch(() => {});
      window.setTimeout(resetCall, 3500);
    }
  }

  async function receiveSignals() {
    if (signalBusy || !$('#chat-view') || $('#chat-view').classList.contains('hidden')) return;
    signalBusy = true;
    try {
      const response = await fetch(`/api?action=signals&code=${encodeURIComponent(code)}&after=${signalCursor}`, {
        cache: 'no-store'
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Call signaling unavailable.');
      for (const signal of data.signals || []) {
        signalCursor = Math.max(signalCursor, Number(signal.id));
        if (signal.senderId === peerId || (signal.targetId && signal.targetId !== peerId)) continue;
        if (signal.type === 'offer') {
          const time = Date.parse(String(signal.time).replace(' ', 'T') + (String(signal.time).includes('Z') ? '' : 'Z'));
          if (Number.isFinite(time) && Date.now() - time > 90000) continue;
          if (activeCall || pendingOffer) {
            sendSignal('busy', {}, signal.senderId, signal.callId).catch(() => {});
            continue;
          }
          pendingOffer = {
            callId: signal.callId,
            senderId: signal.senderId,
            payload: signal.payload
          };
          $('#caller-name').textContent = `${signal.payload.name || 'Someone'} is calling room ${code}`;
          incoming.classList.remove('hidden');
          showDialog();
          setStatus('Incoming video call · answer to join');
          continue;
        }
        if (signal.type === 'ice' && signal.payload.candidate) {
          if (signal.callId === activeCall && pc?.remoteDescription) {
            try {
              await pc.addIceCandidate(signal.payload.candidate);
            } catch (error) {
              console.warn('Could not add ICE candidate', error);
            }
          } else if (signal.callId === activeCall || signal.callId === pendingOffer?.callId || !activeCall) {
            remoteIceQueue.push({
              callId: signal.callId,
              candidate: signal.payload.candidate
            });
            if (remoteIceQueue.length > 256) remoteIceQueue.shift();
          }
          continue;
        }
        if (signal.callId !== activeCall && signal.callId !== pendingOffer?.callId) continue;
        if (signal.type === 'answer' && pc && !remotePeer) {
          remotePeer = signal.senderId;
          await pc.setRemoteDescription(signal.payload.sdp);
          await flushRemoteIce(activeCall);
          await publishLocalIce();
          setStatus('Connecting audio and video…');
        } else if (['reject', 'busy', 'hangup'].includes(signal.type)) {
          setStatus(signal.type === 'busy' ? 'The other person is on another call.' : signal.type === 'reject' ? 'The call was declined.' : 'The other person ended the call.');
          window.setTimeout(resetCall, 1800);
        }
      }
    } catch (error) {
      if (!dialog.classList.contains('hidden')) setStatus('Call signaling unavailable. Check the database setup and try again.');
    } finally {
      signalBusy = false;
    }
  }

  async function replaceMedia(kind, deviceId) {
    try {
      if (!localStream) return;
      const next = await getMedia(kind === 'audio' ? {
        audio: deviceId,
        video: false
      } : {
        audio: false,
        video: deviceId
      });
      const track = kind === 'audio' ? next.getAudioTracks()[0] : next.getVideoTracks()[0];
      const old = kind === 'audio' ? localStream.getAudioTracks()[0] : localStream.getVideoTracks()[0];
      if (old) {
        const sender = pc?.getSenders().find((item) => item.track === old);
        if (sender) await sender.replaceTrack(track);
        localStream.removeTrack(old);
        old.stop();
      }
      localStream.addTrack(track);
      if (kind === 'video') localVideo.srcObject = localStream;
      if (kind === 'audio' && muted) track.enabled = false;
      if (kind === 'video' && cameraOff) track.enabled = false;
      await fillDevices();
    } catch (error) {
      setStatus(error.message || 'Could not change that device.');
    }
  }

  async function toggleScreen() {
    try {
      if (screenTrack) {
        const cameraTrack = localStream?.getVideoTracks()[0];
        const sender = pc?.getSenders().find((item) => item.track?.kind === 'video');
        if (cameraTrack && sender) await sender.replaceTrack(cameraTrack);
        screenTrack.stop();
        screenStream = null;
        screenTrack = null;
        localVideo.srcObject = localStream;
        $('#share-screen').textContent = 'Share screen';
        return;
      }
      if (!navigator.mediaDevices?.getDisplayMedia) throw new Error('Screen sharing is not supported by this browser.');
      screenStream = await navigator.mediaDevices.getDisplayMedia({
        video: true
      });
      screenTrack = screenStream.getVideoTracks()[0];
      const sender = pc?.getSenders().find((item) => item.track?.kind === 'video');
      if (sender) await sender.replaceTrack(screenTrack);
      localVideo.srcObject = screenStream;
      $('#share-screen').textContent = 'Stop sharing';
      screenTrack.addEventListener('ended', () => {
        if (screenTrack) toggleScreen().catch(() => {});
      }, {
        once: true
      });
    } catch (error) {
      setStatus(error.message || 'Could not share your screen.');
    }
  }

  async function sendCallText(event) {
    event.preventDefault();
    const input = $('#call-message-input');
    const text = input.value.trim();
    if (!text) return;
    try {
      const response = await fetch('/api', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          action: 'send',
          code,
          sender: window.lezChatName || 'Guest',
          text
        })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Could not send message.');
      input.value = '';
      window.lezChatRefresh?.();
    } catch (error) {
      setStatus(error.message);
    }
  }

  $('#start-call').addEventListener('click', startCall);
  $('#answer-call').addEventListener('click', answerCall);
  $('#decline-call').addEventListener('click', () => {
    if (pendingOffer) sendSignal('reject', {}, pendingOffer.senderId, pendingOffer.callId).catch(() => {});
    pendingOffer = null;
    incoming.classList.add('hidden');
    resetCall();
  });
  $('#end-call').addEventListener('click', () => {
    if (activeCall) sendSignal('hangup', {}, remotePeer, activeCall).catch(() => {});
    else if (pendingOffer) sendSignal('reject', {}, pendingOffer.senderId, pendingOffer.callId).catch(() => {});
    resetCall();
  });
  $('#mute-call').addEventListener('click', () => {
    muted = !muted;
    localStream?.getAudioTracks().forEach((track) => {
      track.enabled = !muted;
    });
    $('#mute-call').textContent = muted ? 'Unmute mic' : 'Mute mic';
  });
  $('#camera-call').addEventListener('click', () => {
    cameraOff = !cameraOff;
    localStream?.getVideoTracks().forEach((track) => {
      track.enabled = !cameraOff;
    });
    $('#camera-call').textContent = cameraOff ? 'Turn camera on' : 'Turn camera off';
  });
  $('#share-screen').addEventListener('click', toggleScreen);
  $('#pip-call').addEventListener('click', async () => {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else if (remoteVideo.requestPictureInPicture) await remoteVideo.requestPictureInPicture();
      else setStatus('Picture-in-picture is not supported by this browser.');
    } catch (error) {
      setStatus(error.message || 'Picture-in-picture is unavailable.');
    }
  });
  $('#call-message-form').addEventListener('submit', sendCallText);
  $('#call-settings').addEventListener('click', () => $('#device-settings').classList.toggle('hidden'));
  micSelect.addEventListener('change', () => replaceMedia('audio', micSelect.value));
  cameraSelect.addEventListener('change', () => replaceMedia('video', cameraSelect.value));
  $('#close-call-dialog').addEventListener('click', () => {
    if (!activeCall && !pendingOffer) hideDialog();
  });

  window.setInterval(receiveSignals, 500);
  window.addEventListener('beforeunload', () => {
    if (activeCall) navigator.sendBeacon('/api', new Blob([JSON.stringify({
      action: 'signal',
      code,
      callId: activeCall,
      senderId: peerId,
      targetId: remotePeer,
      type: 'hangup',
      payload: {}
    })], {
      type: 'application/json'
    }));
    closePeer();
    releaseMedia();
  });
})();
