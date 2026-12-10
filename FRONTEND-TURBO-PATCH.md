# LezChat Turbo frontend patch

This patch targets the current vanilla HTML files in the repository:
- `room/index.html`
- `call.js`

It keeps `/api.php` as the compatibility URL for ordinary API actions. The Vercel rewrite routes that URL to `api/index.js`.

## 1. Load the realtime helper

In `room/index.html`, add this immediately before the existing `<script src="/call.js"></script>`:

```html
<script src="/realtime.js"></script>
```

## 2. Replace message polling with Neon Realtime

In the inline script in `room/index.html`:

### A. Keep `loadNewMessages()` as a fallback, but add this function after it

```javascript
let stopMessagesRealtime = null;
let messageFallbackTimer = null;

async function startLiveMessages() {
  stopMessagesRealtime = await window.LezChatRealtime.subscribe(
    'messages',
    code,
    (rows, state) => {
      messages = rows.map((row) => ({
        id: Number(row.id),
        sender: row.sender,
        text: row.text || '',
        image: row.image || '',
        imageName: row.imageName || '',
        time: row.time
      }));

      lastMessageId = messages.length
        ? messages[messages.length - 1].id
        : 0;

      renderMessages();

      connectionStatus.textContent = state.status === 'live'
        ? 'Connected · Live message sync.'
        : 'Connecting to live messages…';
      connectionStatus.classList.remove('text-[var(--color-danger)]');
    },
    (error) => {
      console.warn('LezChat live messages stopped:', error);
      if (!messageFallbackTimer) {
        messageFallbackTimer = window.setInterval(loadNewMessages, 2000);
      }
      connectionStatus.textContent = 'Realtime interrupted · Using backup sync.';
    }
  );
}
```

### B. In the successful room-join handler

Find:

```javascript
await loadNewMessages();
messageInput.focus();
window.setInterval(loadNewMessages, 2000);
```

Replace it with:

```javascript
messageInput.focus();

try {
  await startLiveMessages();
} catch (error) {
  console.warn('Realtime unavailable; using polling fallback:', error);
  await loadNewMessages();
  if (!messageFallbackTimer) {
    messageFallbackTimer = window.setInterval(loadNewMessages, 2000);
  }
}
```

### C. In the message-send handler

Keep the `await loadNewMessages()` after sending only as a fallback:

```javascript
if (!stopMessagesRealtime) {
  await loadNewMessages();
}
```

This prevents a redundant HTTP fetch after a successful realtime send.

## 3. Upload images directly to Blob

The current page reads images into Base64 with `FileReader`, then sends that Base64 through the API. Replace that flow.

### A. Add this helper after `apiRequest()`

```javascript
let blobClientPromise;

async function uploadImageDirect(file) {
  if (!blobClientPromise) {
    blobClientPromise = import(
      'https://esm.sh/@vercel/blob@2.9.0/client?bundle'
    );
  }

  const { upload } = await blobClientPromise;
  const safeName = file.name.replace(/[^A-Za-z0-9._-]/g, '_').slice(-100);

  return upload(
    `lezchat/images/${crypto.randomUUID()}-${safeName || 'image'}`,
    file,
    {
      access: 'public',
      handleUploadUrl: '/api/upload',
      contentType: file.type,
      clientPayload: JSON.stringify({ code })
    }
  );
}
```

### B. Replace the `FileReader` section in the image input change handler

Keep the existing MIME type and 2 MB checks. Replace the `FileReader` code with:

```javascript
selectedImage = {
  file,
  name: file.name
};
messageInput.placeholder = 'Image ready — add a message or press Send';
messageInput.focus();
```

### C. Update the message-send handler

Before the `apiRequest('/api.php', ...)` call, upload the selected file:

```javascript
let imageUrl = '';

if (selectedImage?.file) {
  sendButton.textContent = 'Uploading…';
  const uploaded = await uploadImageDirect(selectedImage.file);
  imageUrl = uploaded.url;
}
```

Then change the JSON body fields from:

```javascript
imageData: selectedImage?.data || '',
imageName: selectedImage?.name || ''
```

to:

```javascript
imageUrl,
imageName: selectedImage?.name || ''
```

Restore the button label in your existing `finally` block if needed. Keep the selected image on upload failure so the user can retry.

## 4. Replace call signaling polling

In `call.js`, change the function signature:

```javascript
async function receiveSignals(pushedSignals) {
```

Inside it, replace the current fetch block:

```javascript
const url = `/api.php?action=signals&code=${encodeURIComponent(code)}&after=${signalCursor}`;
const response = await fetch(url, {
  cache: 'no-store'
});
const data = await response.json();
if (!response.ok) throw new Error(data.error || 'Call signaling unavailable.');
for (const signal of data.signals || []) {
```

with:

```javascript
let signals = pushedSignals;

if (!Array.isArray(signals)) {
  const url = `/api.php?action=signals&code=${encodeURIComponent(code)}&after=${signalCursor}`;
  const response = await fetch(url, { cache: 'no-store' });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Call signaling unavailable.');
  signals = data.signals || [];
}

for (const signal of signals) {
  if (Number(signal.id) <= signalCursor) continue;
```

Finally, replace:

```javascript
window.setInterval(receiveSignals, 800);
```

with:

```javascript
let signalFallbackTimer = null;

async function startLiveSignals() {
  try {
    await window.LezChatRealtime.subscribe(
      'signals',
      code,
      (signals) => receiveSignals(signals),
      (error) => {
        console.warn('LezChat live signaling stopped:', error);
        if (!signalFallbackTimer) {
          signalFallbackTimer = window.setInterval(receiveSignals, 800);
        }
      }
    );
  } catch (error) {
    console.warn('Realtime signaling unavailable; using polling:', error);
    if (!signalFallbackTimer) {
      signalFallbackTimer = window.setInterval(receiveSignals, 800);
    }
  }
}

startLiveSignals();
```

The `signalCursor` already in `call.js` prevents replaying old signals as new events.

## 5. Keep the fallback

The old GET `/api.php?action=messages` and `/api.php?action=signals` endpoints remain available. If Neon Realtime is temporarily unavailable, the frontend falls back to the existing polling behavior.
