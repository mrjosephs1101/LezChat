(() => {
  let clientPromise;

  async function getClient() {
    if (!clientPromise) {
      clientPromise = (async () => {
        const response = await fetch('/api/live-config', { cache: 'no-store' });
        const config = await response.json();
        if (!response.ok || !config.url) {
          throw new Error(config.error || 'Realtime is not configured.');
        }

        const { createRealtimeClient } = await import(
          'https://esm.sh/@neon/realtime@0.1.2/client?bundle'
        );

        return createRealtimeClient({
          url: config.url,
          logLevel: 'warn'
        });
      })().catch((error) => {
        clientPromise = null;
        throw error;
      });
    }

    return clientPromise;
  }

  async function fetchSealedQuery(kind, code) {
    const response = await fetch('/api/live', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify({ kind, code })
    });

    const sealed = await response.json();
    if (!response.ok) {
      throw new Error(sealed.error || 'Could not authorize realtime feed.');
    }
    return sealed;
  }

  async function subscribe(kind, code, onData, onError) {
    const client = await getClient();
    let sealed = await fetchSealedQuery(kind, code);
    const subscription = client.subscribe(sealed);

    subscription.onChange((snapshot) => {
      if (Array.isArray(snapshot.data)) {
        onData(snapshot.data, snapshot.status);
      }
    });

    let stopped = false;
    let timer;

    function stop() {
      stopped = true;
      clearTimeout(timer);
      subscription.unsubscribe();
    }

    function schedule(expiresAt) {
      clearTimeout(timer);
      if (!stopped) {
        timer = setTimeout(renew, Math.max(0, expiresAt - Date.now() - 10000));
      }
    }

    async function renew() {
      if (stopped) return;
      try {
        const next = await fetchSealedQuery(kind, code);
        await subscription.renew(next);
        sealed = next;
        schedule(sealed.expiresAt);
      } catch (error) {
        if (!stopped) {
          onError?.(error);
          stop();
        }
      }
    }

    subscription.onStateChange((state) => {
      if (state.status === 'error') {
        onError?.(state.error || new Error('Realtime subscription failed.'));
        stop();
      }
    });

    schedule(sealed.expiresAt);
    return stop;
  }

  window.LezChatRealtime = { subscribe };
})();
