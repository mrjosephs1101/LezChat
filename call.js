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
  let signalTimer = null;
  let muted = false;
  let cameraOff = false;
  let ringingTimer = null;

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

  function callId() {
    return crypto.randomUUID().replaceAll('-', '');
  }

  async function api(action, body = {}) {
    const response = await fetch('/api.php', {
      method: 'POST',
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
      payload: JSON.stringify(payload)
    });
  }

  async function fillDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    const devices = await navigator.mediaDevices.enumerateDevices();
    const fill = (select, kind, chosen) => {
      const list = devices.filter((device) => device.kind === kind);
      select.replaceChildren();
      list.forEach((device, index) => {
        const option = document.createElement('option');
        option.value = device.deviceId;
        option.textContent = device.label || `${kind === 'audioinput' ? 'Microphone' : 'Camera'} ${index + 1}`;
        select.append(option);
      });
      if (chosen) select.value = chosen;
    };
    fill(micSelect, 'audioinput', localStream?.getAudioTracks()[0]?.getSettings().deviceId);
    fill(cameraSelect, 'videoinput', localStream?.getVideoTracks()[0]?.getSettings().deviceId);
  }

  async function getMedia(device = {}) {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Video calling requires a secure HTTPS connection and a browser that supports camera access.');
    return navigator.mediaDevices.getUserMedia({
      audio: device.audio ? {
        deviceId: {
          exact: device.audio
        }
      } : true,
      video: device.video ? {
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
      }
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
  }

  async function preparePeer(remoteId) {
    closePeer();
    remotePeer = remoteId;
    pc = new RTCPeerConnection({
      iceServers: [{
        urls: 'stun:stun.l.google.com:19302'
      }]
    });
    localStream.getTracks().forEach((track) => pc.addTrack(track, localStream));
    pc.onicecandidate = (event) => {
      if (event.candidate && activeCall && remotePeer) sendSignal('ice', {
        candidate: event.candidate.toJSON()
      }, remotePeer).catch(() => {});
    };
    pc.ontrack = (event) => {
      remoteVideo.srcObject = event.streams[0];
      remoteVideo.play().catch(() => {});
      setStatus('Connected · video and audio are live');
      $('#call-indicator').textContent = 'In call';
    };
    pc.onconnectionstatechange = () => {
      if (pc && ['failed', 'disconnected'].includes(pc.connectionState)) setStatus('Connection interrupted · trying to reconnect…');
    };
  }

  function releaseMedia() {
    if (localStream) localStream.getTracks().forEach((track) => track.stop());
    localStream = null;
    localVideo.srcObject = null;
  }

  function resetCall() {
    window.clearTimeout(ringingTimer);
    closePeer();
    releaseMedia();
    activeCall = '';
    remotePeer = '';
    pendingOffer = null;
    muted = false;
    cameraOff = false;
    $('#mute-call').textContent = 'Mute mic';
    $('#camera-call').textContent = 'Turn camera off';
    $('#call-indicator').textContent = 'Ready';
    incoming.classList.add('hidden');
    actions.classList.remove('hidden');
    hideDialog();
  }

  async function startCall() {
    try {
      activeCall = callId();
      showDialog();
      setStatus('Requesting camera and microphone access…');
      localStream = await getMedia();
      localVideo.srcObject = localStream;
      await fillDevices();
      setStatus('Calling room members… Keep this window open while they answer.');
      actions.classList.remove('hidden');
      await preparePeer('');
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await sendSignal('offer', {
        sdp: pc.localDescription
      });
      ringingTimer = window.setTimeout(() => {
        if (activeCall && !remotePeer) {
          setStatus('No answer yet. You can keep waiting or end the call.');
          sendSignal('hangup', {}, '', activeCall).catch(() => {});
          activeCall = '';
        }
      }, 60000);
    } catch (error) {
      setStatus(error.message || 'Could not start the call. Check your camera and microphone permissions.');
      $('#call-indicator').textContent = 'Could not connect';
      window.setTimeout(resetCall, 3500);
    }
  }

  async function answerCall() {
    if (!pendingOffer) return;
    try {
      activeCall = pendingOffer.callId;
      remotePeer = pendingOffer.senderId;
      incoming.classList.add('hidden');
      setStatus('Requesting camera and microphone access…');
      localStream = await getMedia();
      localVideo.srcObject = localStream;
      await fillDevices();
      await preparePeer(remotePeer);
      await pc.setRemoteDescription(pendingOffer.payload.sdp);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await sendSignal('answer', {
        sdp: pc.localDescription
      }, remotePeer);
      setStatus('Joining the call…');
      pendingOffer = null;
    } catch (error) {
      setStatus(error.message || 'Could not answer. Check your camera and microphone permissions.');
      sendSignal('reject', {}, remotePeer, activeCall).catch(() => {});
      window.setTimeout(resetCall, 3500);
    }
  }

  async function receiveSignals() {
    if (!$('#chat-view') || $('#chat-view').classList.contains('hidden')) return;
    try {
      const url = `/api.php?action=signals&code=${encodeURIComponent(code)}&after=${signalCursor}`;
      const response = await fetch(url, {
        cache: 'no-store'
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Call signaling unavailable.');
      for (const signal of data.signals || []) {
        signalCursor = Math.max(signalCursor, Number(signal.id));
        if (signal.senderId === peerId || (signal.targetId && signal.targetId !== peerId)) continue;
        if (signal.type === 'offer') {
          if (activeCall || pendingOffer) {
            sendSignal('busy', {}, signal.senderId, signal.callId).catch(() => {});
            continue;
          }
          const time = Date.parse(signal.time.replace(' ', 'T') + 'Z');
          if (Number.isFinite(time) && Date.now() - time > 90000) continue;
          pendingOffer = {
            callId: signal.callId,
            senderId: signal.senderId,
            payload: signal.payload
          };
          $('#caller-name').textContent = 'Someone in room ' + code + ' is calling';
          incoming.classList.remove('hidden');
          showDialog();
          setStatus('Incoming video call');
        } else if (signal.callId === activeCall) {
          if (signal.type === 'answer' && pc && !remotePeer) {
            remotePeer = signal.senderId;
            window.clearTimeout(ringingTimer);
            await pc.setRemoteDescription(signal.payload.sdp);
            setStatus('Connecting audio and video…');
          } else if (signal.type === 'ice' && pc && remotePeer === signal.senderId && signal.payload.candidate) {
            try {
              await pc.addIceCandidate(signal.payload.candidate);
            } catch (error) {
              console.warn('Could not add call candidate', error);
            }
          } else if (signal.type === 'reject' || signal.type === 'busy' || signal.type === 'hangup') {
            setStatus(signal.type === 'busy' ? 'The other person is on another call.' : signal.type === 'reject' ? 'The call was declined.' : 'The other person ended the call.');
            window.setTimeout(resetCall, 1800);
          }
        } else if (signal.type === 'reject' && pendingOffer?.callId === signal.callId) {
          pendingOffer = null;
          incoming.classList.add('hidden');
          setStatus('The call was declined.');
          window.setTimeout(resetCall, 1800);
        }
      }
    } catch (error) {
      if (!dialog.classList.contains('hidden')) setStatus('Call signaling is unavailable. Check that the database has the latest schema.');
    }
  }

  async function replaceMedia(kind, deviceId) {
    try {
      if (!localStream) return;
      const next = await getMedia({
        audio: kind === 'audio' ? deviceId : undefined,
        video: kind === 'video' ? deviceId : undefined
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
      next.getTracks().filter((item) => item !== track).forEach((item) => item.stop());
      await fillDevices();
    } catch (error) {
      setStatus(error.message || 'Could not change that device.');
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
  $('#call-settings').addEventListener('click', () => $('#device-settings').classList.toggle('hidden'));
  micSelect.addEventListener('change', () => replaceMedia('audio', micSelect.value));
  cameraSelect.addEventListener('change', () => replaceMedia('video', cameraSelect.value));
  $('#close-call-dialog').addEventListener('click', () => {
    if (activeCall || pendingOffer) return;
    hideDialog();
  });

  window.setInterval(receiveSignals, 800);
  window.addEventListener('beforeunload', () => {
    if (activeCall) navigator.sendBeacon('/api.php', new Blob([JSON.stringify({
      action: 'signal',
      code,
      callId: activeCall,
      senderId: peerId,
      targetId: remotePeer,
      type: 'hangup',
      payload: '{}'
    })], {
      type: 'application/json'
    }));
    closePeer();
    releaseMedia();
  });
})();
