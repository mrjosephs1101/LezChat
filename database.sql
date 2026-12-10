-- Run this SQL in the MySQL database you create in your hosting control panel.
-- Select your LezChat database before running it.

CREATE TABLE IF NOT EXISTS rooms (
  code CHAR(6) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS call_signals (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  room_code CHAR(6) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  call_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  sender_id VARCHAR(80) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  target_id VARCHAR(80) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  signal_type VARCHAR(16) NOT NULL,
  payload LONGTEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_call_signals_room_id (room_code, id),
  KEY idx_call_signals_call (call_id),
  CONSTRAINT fk_signals_room FOREIGN KEY (room_code) REFERENCES rooms (code) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS messages (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  room_code CHAR(6) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  sender VARCHAR(32) NOT NULL,
  message_text TEXT NOT NULL,
  image_data LONGTEXT NULL,
  image_name VARCHAR(200) NOT NULL DEFAULT '',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_messages_room_id (room_code, id),
  CONSTRAINT fk_messages_room
    FOREIGN KEY (room_code) REFERENCES rooms (code)
    ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
