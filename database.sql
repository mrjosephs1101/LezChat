-- Run in the Neon SQL Editor to create LezChat's PostgreSQL tables.
CREATE TABLE IF NOT EXISTS rooms (
  code CHAR(6) PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS call_signals (
  id BIGSERIAL PRIMARY KEY,
  room_code CHAR(6) NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
  call_id CHAR(32) NOT NULL,
  sender_id VARCHAR(80) NOT NULL,
  target_id VARCHAR(80) NOT NULL DEFAULT '',
  signal_type VARCHAR(16) NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_call_signals_room_id ON call_signals(room_code, id);
CREATE INDEX IF NOT EXISTS idx_call_signals_call ON call_signals(call_id);

CREATE TABLE IF NOT EXISTS room_presence (
  id BIGSERIAL PRIMARY KEY,
  room_code CHAR(6) NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
  peer_id VARCHAR(80) NOT NULL,
  display_name VARCHAR(32) NOT NULL,
  last_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(room_code, peer_id)
);
CREATE INDEX IF NOT EXISTS idx_presence_room_id ON room_presence(room_code, id);

CREATE TABLE IF NOT EXISTS messages (
  id BIGSERIAL PRIMARY KEY,
  room_code CHAR(6) NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
  sender VARCHAR(32) NOT NULL,
  message_text TEXT NOT NULL DEFAULT '',
  image_data TEXT,
  image_name VARCHAR(200) NOT NULL DEFAULT '',
  audio_data TEXT,
  audio_name VARCHAR(200) NOT NULL DEFAULT '',
  audio_type VARCHAR(80) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_messages_room_id ON messages(room_code, id);
