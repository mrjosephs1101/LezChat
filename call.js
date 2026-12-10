
(() => {
  'use strict';

  // ============================================================
  // CONFIGURATION
  // ============================================================

  const API = '/api';
  const SIGNAL_POLL_INTERVAL = 1200;
  const CALL_TIMEOUT = 60000;
  const MAX_SIGNAL_AGE = 90000;

  const ICE_SERVERS = [
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:stun.l.google.com:19302' }
  ];

  // ============================================================
  // ELEMENTS
  // ============================================================

  const $ = (selector) => document.querySelector(selector);

  const code =
    new URLSearchParams(location.search)
      .get('code')
      ?.toUpperCase() || '';

  const peerId =
    sessionStorage.getItem('lezchat_peer') ||
    crypto.randomUUID().replaceAll('-', '');

  sessionStorage.setItem('lezchat_peer', peerId);

  const dialog = $('#call-dialog');
  const status = $('#call-status');
  const incoming = $('#incoming-call');
  const actions = $('#call-actions');

  const localVideo = $('#local-video');
  const remoteVideo = $('#remote-video');

  const micSelect = $('#mic-select');
  const cameraSelect = $('#camera-select');

  const indicator = $('#call-indicator');

  // ============================================================
  // STATE
  // ============================================================

  let pc = null;
  let localStream = null;

  let activeCall = '';
  let remotePeer = '';

  let pendingOffer = null;

  let signalCursor = 0;
  let signalTimer = null;
  let signalSubscription = null;

  let polling = false;
  let realtimeActive = false;

  let muted = false;
  let cameraOff = false;

  let ringingTimer = null;
  let cleanupTimer = null;

  let pendingIceCandidates = [];
  let outgoingIceCandidates = [];

  let closing = false;

  // ============================================================
  // UI HELPERS
  // ============================================================

  function setStatus(message) {
    if (status) status.textContent = message;
  }

  function setIndicator(message) {
    if (indicator) indicator.textContent = message;
  }

  function showDialog() {
    dialog?.classList.remove('hidden');
    dialog?.classList.add('flex');
  }

  function hideDialog() {
    dialog?.classList.add('hidden');
    dialog?.classList.remove('flex');
  }

  function setButtonText(selector, message) {
    const element = $(selector);
    if (element) element.textContent = message;
  }

  function callId() {
    return crypto.randomUUID().replaceAll('-', '');
  }

  function parsePayload(payload) {
    if (typeof payload === 'string') {
      try {
        return JSON.parse(payload);
      } catch {
        return {};
      }
    }

    return payload || {};
  }

  function normalizeSignal(signal) {
    if (!signal) return null;

    return {
      id: Number(signal.id || signal.signal_id || 0),
      callId: signal.callId || signal.call_id || '',
      senderId: signal.senderId || signal.sender_id || '',
      targetId: signal.targetId || signal.target_id || '',
      type: signal.type || '',
      payload: parsePayload(signal.payload),
      time: signal.time || signal.created_at || ''
    };
  }

  // ============================================================
  // API
  // ============================================================

  async function api(action, body = {}) {
    const response = await fetch(API, {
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

    if (!response.ok) {
      throw new Error(
        data.error || 'The call service is unavailable.'
      );
    }

    return data;
  }

  async function sendSignal(
    type,
    payload = {},
    target = '',
    id = activeCall
  ) {
    if (!id) return;

    return api('signal', {
      callId: id,
      senderId: peerId,
      targetId: target,
      type,
      payload: JSON.stringify(payload)
    });
  }

  // ============================================================
  // MEDIA
  // ============================================================

  async function getMedia(device = {}) {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error(
        'Video calling requires HTTPS and a browser that supports camera access.'
      );
    }

    return navigator.mediaDevices.getUserMedia({
      audio: device.audio
        ? { deviceId: { exact: device.audio } }
        : true,

      video: device.video
        ? { deviceId: { exact: device.video } }
        : {
            width: { ideal: 1280 },
            height: { ideal: 720 },
            frameRate: { ideal: 30, max: 30 }
          }
    });
  }

  async function fillDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) return;

    const devices =
      await navigator.mediaDevices.enumerateDevices();

    function populate(select, kind, selectedId) {
      if (!select) return;

      const matching = devices.filter(
        (device) => device.kind === kind
      );

      select.replaceChildren();

      matching.forEach((device, index) => {
        const option = document.createElement('option');

        option.value = device.deviceId;

        option.textContent =
          device.label ||
          `${kind === 'audioinput' ? 'Microphone' : 'Camera'} ${index + 1}`;

        select.append(option);
      });

      if (selectedId) {
        select.value = selectedId;
      }
    }

    populate(
      micSelect,
      'audioinput',
      localStream?.getAudioTracks()[0]?.getSettings().deviceId
    );

    populate(
      cameraSelect,
      'videoinput',
      localStream?.getVideoTracks()[0]?.getSettings().deviceId
    );
  }

  function releaseMedia() {
    if (localStream) {
      localStream.getTracks().forEach((track) => track.stop());
    }

    localStream = null;

    if (localVideo) localVideo.srcObject = null;
    if (remoteVideo) remoteVideo.srcObject = null;
  }

  // ============================================================
  // WEBRTC
  // ============================================================

  function closePeer() {
    if (pc) {
      pc.onicecandidate = null;
      pc.ontrack = null;
      pc.onconnectionstatechange = null;
      pc.oniceconnectionstatechange = null;

      pc.close();
    }

    pc = null;

    pendingIceCandidates = [];
    outgoingIceCandidates = [];

    if (remoteVideo) {
      remoteVideo.srcObject = null;
    }
  }

  async function flushPendingIce() {
    if (!pc?.remoteDescription) return;

    const candidates = pendingIceCandidates.splice(0);

    for (const candidate of candidates) {
      try {
        await pc.addIceCandidate(candidate);
      } catch (error) {
        console.warn('Could not add queued ICE candidate:', error);
      }
    }
  }

  async function flushOutgoingIce() {
    if (!remotePeer || !activeCall) return;

    const candidates = outgoingIceCandidates.splice(0);

    for (const candidate of candidates) {
      sendSignal(
        'ice',
        { candidate },
        remotePeer
      ).catch(console.warn);
    }
  }

  async function preparePeer(remoteId = '') {
    closePeer();

    remotePeer = remoteId;

    pc = new RTCPeerConnection({
      iceServers: ICE_SERVERS,
      iceCandidatePoolSize: 10
    });

    localStream.getTracks().forEach((track) => {
      pc.addTrack(track, localStream);
    });

    pc.onicecandidate = (event) => {
      if (!event.candidate || !activeCall) return;

      const candidate = event.candidate.toJSON();

      // Don't lose candidates generated before the remote peer
      // has been identified.
      if (!remotePeer) {
        outgoingIceCandidates.push(candidate);
        return;
      }

      sendSignal(
        'ice',
        { candidate },
        remotePeer
      ).catch(console.warn);
    };

    pc.ontrack = (event) => {
      if (!remoteVideo) return;

      if (event.streams?.[0]) {
        remoteVideo.srcObject = event.streams[0];
      }

      remoteVideo.play().catch(() => {});

      setStatus('Connected · video and audio are live');
      setIndicator('In call');
    };

    pc.onconnectionstatechange = () => {
      if (!pc) return;

      switch (pc.connectionState) {
        case 'connected':
          setStatus('Connected · video and audio are live');
          setIndicator('In call');
          break;

        case 'connecting':
          setStatus('Establishing connection…');
          break;

        case 'disconnected':
          setStatus('Connection interrupted · attempting to reconnect…');
          break;

        case 'failed':
          setStatus(
            'Connection failed. Your network may require a TURN relay.'
          );
          break;

        case 'closed':
          break;
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (!pc) return;

      if (pc.iceConnectionState === 'failed') {
        setStatus(
          'Network connection failed. Check your network or TURN configuration.'
        );
      }
    };
  }

  // ============================================================
  // RESET
  // ============================================================

  function stopTimers() {
    window.clearTimeout(ringingTimer);
    window.clearTimeout(cleanupTimer);

    ringingTimer = null;
    cleanupTimer = null;
  }

  function resetCall() {
    stopTimers();

    closePeer();
    releaseMedia();

    activeCall = '';
    remotePeer = '';
    pendingOffer = null;

    muted = false;
    cameraOff = false;

    closing = false;

    setButtonText('#mute-call', 'Mute mic');
    setButtonText('#camera-call', 'Turn camera off');

    setIndicator('Ready');

    incoming?.classList.add('hidden');
    actions?.classList.remove('hidden');

    hideDialog();
  }

  // ============================================================
  // START CALL
  // ============================================================

  async function startCall() {
    if (activeCall || pendingOffer) return;

    try {
      activeCall = callId();

      showDialog();

      setIndicator('Calling…');
      setStatus('Requesting camera and microphone access…');

      localStream = await getMedia();

      localVideo.srcObject = localStream;
      localVideo.play().catch(() => {});

      await fillDevices();

      setStatus(
        'Calling room members… Keep this window open while they answer.'
      );

      actions?.classList.remove('hidden');

      await preparePeer('');

      const offer = await pc.createOffer();

      await pc.setLocalDescription(offer);

      await sendSignal('offer', {
        sdp: pc.localDescription
      });

      ringingTimer = window.setTimeout(async () => {
        if (!activeCall || remotePeer) return;

        const expiredCall = activeCall;

        setStatus('No answer. The call has timed out.');

        await sendSignal(
          'hangup',
          {},
          '',
          expiredCall
        ).catch(() => {});

        cleanupTimer = window.setTimeout(resetCall, 2000);
      }, CALL_TIMEOUT);

    } catch (error) {
      console.error('Could not start call:', error);

      setStatus(
        error.message ||
        'Could not start the call. Check your camera and microphone permissions.'
      );

      setIndicator('Could not connect');

      cleanupTimer = window.setTimeout(resetCall, 3500);
    }
  }

  // ============================================================
  // ANSWER CALL
  // ============================================================

  async function answerCall() {
    if (!pendingOffer || activeCall) return;

    const offer = pendingOffer;

    try {
      activeCall = offer.callId;
      remotePeer = offer.senderId;

      incoming?.classList.add('hidden');

      setStatus('Requesting camera and microphone access…');

      localStream = await getMedia();

      localVideo.srcObject = localStream;
      localVideo.play().catch(() => {});

      await fillDevices();

      await preparePeer(remotePeer);

      await pc.setRemoteDescription(offer.payload.sdp);

      await flushPendingIce();

      const answer = await pc.createAnswer();

      await pc.setLocalDescription(answer);

      await sendSignal(
        'answer',
        { sdp: pc.localDescription },
        remotePeer
      );

      pendingOffer = null;

      setStatus('Joining the call…');

    } catch (error) {
      console.error('Could not answer call:', error);

      setStatus(
        error.message ||
        'Could not answer. Check your camera and microphone permissions.'
      );

      sendSignal(
        'reject',
        {},
        remotePeer,
        activeCall
      ).catch(() => {});

      cleanupTimer = window.setTimeout(resetCall, 3500);
    }
  }

  // ============================================================
  // SIGNAL PROCESSING
  // ============================================================

  async function handleSignal(rawSignal) {
    const signal = normalizeSignal(rawSignal);

    if (!signal) return;

    if (signal.id) {
      signalCursor = Math.max(signalCursor, signal.id);
    }

    // Ignore our own signals and signals addressed to someone else.
    if (signal.senderId === peerId) return;

    if (signal.targetId && signal.targetId !== peerId) return;

    // ----------------------------------------------------------
    // INCOMING OFFER
    // ----------------------------------------------------------

    if (signal.type === 'offer') {
      if (activeCall || pendingOffer) {
        sendSignal(
          'busy',
          {},
          signal.senderId,
          signal.callId
        ).catch(() => {});

        return;
      }

      if (signal.time) {
        const time = Date.parse(
          signal.time.replace(' ', 'T') + 'Z'
        );

        if (
          Number.isFinite(time) &&
          Date.now() - time > MAX_SIGNAL_AGE
        ) {
          return;
        }
      }

      pendingOffer = {
        callId: signal.callId,
        senderId: signal.senderId,
        payload: signal.payload
      };

      const callerName = $('#caller-name');

      if (callerName) {
        callerName.textContent =
          `Someone in room ${code} is calling`;
      }

      incoming?.classList.remove('hidden');

      showDialog();

      setStatus('Incoming video call');

      return;
    }

    // ----------------------------------------------------------
    // SIGNALS FOR AN ACTIVE CALL
    // ----------------------------------------------------------

    if (signal.callId === activeCall) {

      // ANSWER
      if (
        signal.type === 'answer' &&
        pc &&
        !remotePeer
      ) {
        remotePeer = signal.senderId;

        window.clearTimeout(ringingTimer);

        try {
          await pc.setRemoteDescription(
            signal.payload.sdp
          );

          await flushPendingIce();
          await flushOutgoingIce();

          setStatus('Connecting audio and video…');

        } catch (error) {
          console.error('Could not process answer:', error);

          setStatus('Could not establish the connection.');
        }

        return;
      }

      // ICE CANDIDATE
      if (
        signal.type === 'ice' &&
        pc &&
        remotePeer === signal.senderId &&
        signal.payload.candidate
      ) {
        const candidate = signal.payload.candidate;

        if (!pc.remoteDescription) {
          pendingIceCandidates.push(candidate);
        } else {
          try {
            await pc.addIceCandidate(candidate);
          } catch (error) {
            console.warn('Could not add ICE candidate:', error);
          }
        }

        return;
      }

      // REMOTE PEER ENDED OR DECLINED
      if (
        signal.senderId === remotePeer &&
        ['reject', 'hangup'].includes(signal.type)
      ) {
        setStatus(
          signal.type === 'reject'
            ? 'The call was declined.'
            : 'The other person ended the call.'
        );

        cleanupTimer = window.setTimeout(resetCall, 1800);

        return;
      }

      // BUSY RESPONSES FROM OTHER ROOM MEMBERS
      if (signal.type === 'busy' && !remotePeer) {
        setStatus(
          'A room member is already in another call. Waiting for other members…'
        );

        return;
      }

      // A decline from another room member does not end
      // the call if someone else may still answer.
      if (signal.type === 'reject' && !remotePeer) {
        setStatus('Someone declined. Still waiting for an answer…');
      }

      return;
    }

    // ----------------------------------------------------------
    // DECLINE AN INCOMING CALL
    // ----------------------------------------------------------

    if (
      signal.type === 'reject' &&
      pendingOffer?.callId === signal.callId &&
      signal.senderId === pendingOffer.senderId
    ) {
      pendingOffer = null;

      incoming?.classList.add('hidden');

      setStatus('The caller cancelled the call.');

      cleanupTimer = window.setTimeout(resetCall, 1800);
    }
  }

  // ============================================================
  // POLLING FALLBACK
  // ============================================================

  async function pollSignals() {
    if (polling || !code) return;

    polling = true;

    try {
      const url =
        `${API}?action=signals` +
        `&code=${encodeURIComponent(code)}` +
        `&after=${signalCursor}`;

      const response = await fetch(url, {
        cache: 'no-store'
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(
          data.error || 'Call signaling unavailable.'
        );
      }

      for (const signal of data.signals || []) {
        await handleSignal(signal);
      }

    } catch (error) {
      console.warn('Signal polling failed:', error);

      if (!dialog?.classList.contains('hidden')) {
        setStatus(
          'Call signaling is temporarily unavailable. Reconnecting…'
        );
      }

    } finally {
      polling = false;
    }
  }

  function startPolling() {
    if (signalTimer) return;

    realtimeActive = false;

    // Fetch immediately, then poll as a fallback.
    pollSignals();

    signalTimer = window.setInterval(
      pollSignals,
      SIGNAL_POLL_INTERVAL
    );
  }

  function stopPolling() {
    if (signalTimer) {
      window.clearInterval(signalTimer);
      signalTimer = null;
    }
  }

  // ============================================================
  // NEON REALTIME
  // ============================================================

  function stopRealtime() {
    if (typeof signalSubscription === 'function') {
      signalSubscription();
    } else if (signalSubscription?.unsubscribe) {
      signalSubscription.unsubscribe();
    } else if (signalSubscription?.close) {
      signalSubscription.close();
    }

    signalSubscription = null;
    realtimeActive = false;
  }

  function startRealtime() {
    if (!window.LezChatRealtime?.subscribe) {
      startPolling();
      return;
    }

    try {
      stopPolling();

      signalSubscription =
        window.LezChatRealtime.subscribe(
          'signals',
          code,

          async (data) => {
            // Support either individual rows or batches.
            const rows = Array.isArray(data)
              ? data
              : Array.isArray(data?.data)
                ? data.data
                : Array.isArray(data?.rows)
                  ? data.rows
                  : [data?.new || data?.record || data];

            for (const row of rows) {
              if (!row) continue;

              await handleSignal(row);
            }
          },

          (error) => {
            console.warn('Neon Realtime disconnected:', error);

            stopRealtime();
            startPolling();
          }
        );

      realtimeActive = true;

      // Catch signals that arrived while the subscription
      // was being established.
      pollSignals();

    } catch (error) {
      console.warn('Could not initialize Neon Realtime:', error);

      stopRealtime();
      startPolling();
    }
  }

  // ============================================================
  // DEVICE SWITCHING
  // ============================================================

  async function replaceMedia(kind, deviceId) {
    if (!localStream) return;

    let nextStream = null;

    try {
      const constraints = {
        audio: kind === 'audio'
          ? {
              deviceId: { exact: deviceId }
            }
          : false,

        video: kind === 'video'
          ? {
              deviceId: { exact: deviceId },
              width: { ideal: 1280 },
              height: { ideal: 720 },
              frameRate: { ideal: 30, max: 30 }
            }
          : false
      };

      nextStream =
        await navigator.mediaDevices.getUserMedia(
          constraints
        );

      const nextTrack = kind === 'audio'
        ? nextStream.getAudioTracks()[0]
        : nextStream.getVideoTracks()[0];

      if (!nextTrack) {
        throw new Error('The selected device did not provide a track.');
      }

      const oldTrack = kind === 'audio'
        ? localStream.getAudioTracks()[0]
        : localStream.getVideoTracks()[0];

      const sender = pc?.getSenders().find(
        (item) => item.track === oldTrack
      );

      if (sender) {
        await sender.replaceTrack(nextTrack);
      }

      if (oldTrack) {
        localStream.removeTrack(oldTrack);
        oldTrack.stop();
      }

      localStream.addTrack(nextTrack);

      if (kind === 'audio' && muted) {
        nextTrack.enabled = false;
      }

      if (kind === 'video' && cameraOff) {
        nextTrack.enabled = false;
      }

      if (kind === 'video' && localVideo) {
        localVideo.srcObject = localStream;
      }

      // Stop any unused tracks from the temporary stream.
      nextStream.getTracks()
        .filter((track) => track !== nextTrack)
        .forEach((track) => track.stop());

      await fillDevices();

      setStatus(
        kind === 'audio'
          ? 'Microphone changed successfully.'
          : 'Camera changed successfully.'
      );

    } catch (error) {
      nextStream?.getTracks().forEach((track) => track.stop());

      console.error('Device switching failed:', error);

      setStatus(
        error.message || 'Could not change that device.'
      );
    }
  }

  // ============================================================
  // BUTTON EVENTS
  // ============================================================

  $('#start-call')?.addEventListener('click', startCall);

  $('#answer-call')?.addEventListener('click', answerCall);

  $('#decline-call')?.addEventListener('click', () => {
    if (pendingOffer) {
      sendSignal(
        'reject',
        {},
        pendingOffer.senderId,
        pendingOffer.callId
      ).catch(() => {});
    }

    pendingOffer = null;

    incoming?.classList.add('hidden');

    resetCall();
  });

  $('#end-call')?.addEventListener('click', () => {
    if (activeCall) {
      sendSignal(
        'hangup',
        {},
        remotePeer,
        activeCall
      ).catch(() => {});
    } else if (pendingOffer) {
      sendSignal(
        'reject',
        {},
        pendingOffer.senderId,
        pendingOffer.callId
      ).catch(() => {});
    }

    resetCall();
  });

  $('#mute-call')?.addEventListener('click', () => {
    muted = !muted;

    localStream?.getAudioTracks().forEach((track) => {
      track.enabled = !muted;
    });

    setButtonText(
      '#mute-call',
      muted ? 'Unmute mic' : 'Mute mic'
    );
  });

  $('#camera-call')?.addEventListener('click', () => {
    cameraOff = !cameraOff;

    localStream?.getVideoTracks().forEach((track) => {
      track.enabled = !cameraOff;
    });

    setButtonText(
      '#camera-call',
      cameraOff ? 'Turn camera on' : 'Turn camera off'
    );
  });

  $('#call-settings')?.addEventListener('click', () => {
    $('#device-settings')?.classList.toggle('hidden');
  });

  micSelect?.addEventListener('change', () => {
    replaceMedia('audio', micSelect.value);
  });

  cameraSelect?.addEventListener('change', () => {
    replaceMedia('video', cameraSelect.value);
  });

  $('#close-call-dialog')?.addEventListener('click', () => {
    if (activeCall || pendingOffer) return;

    hideDialog();
  });

  // ============================================================
  // CONNECTION LIFECYCLE
  // ============================================================

  function handleVisibilityChange() {
    if (document.visibilityState === 'visible') {
      if (!realtimeActive) {
        pollSignals();
      }
    }
  }

  document.addEventListener(
    'visibilitychange',
    handleVisibilityChange
  );

  window.addEventListener('beforeunload', () => {
    if (activeCall) {
      const body = JSON.stringify({
        action: 'signal',
        code,
        callId: activeCall,
        senderId: peerId,
        targetId: remotePeer,
        type: 'hangup',
        payload: '{}'
      });

      navigator.sendBeacon(
        API,
        new Blob([body], {
          type: 'application/json'
        })
      );
    }

    stopRealtime();
    stopPolling();

    closePeer();
    releaseMedia();
  });

  // ============================================================
  // INITIALIZATION
  // ============================================================

  if (code) {
    startRealtime();
  } else {
    console.warn('LezChat: No room code was provided.');
  }

})();
