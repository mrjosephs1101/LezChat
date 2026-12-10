<?php
// LezChat JSON API for a MySQL database.
// Replace these values with the database details shown in your InfinityFree control panel.
$dbHost = 'YOUR_DATABASE_HOST';
$dbName = 'YOUR_DATABASE_NAME';
$dbUser = 'YOUR_DATABASE_USERNAME';
$dbPassword = 'YOUR_DATABASE_PASSWORD';

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store, no-cache, must-revalidate, max-age=0');

function respond(int $status, array $data): void
{
    http_response_code($status);
    echo json_encode($data, JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE);
    exit;
}

function roomCodeIsValid(string $code): bool
{
    return preg_match('/^[A-Z0-9]{6}$/', $code) === 1;
}

function requestBody(): array
{
    $raw = file_get_contents('php://input');
    $data = json_decode($raw ?: '', true);
    if (!is_array($data)) {
        respond(400, ['error' => 'Send a valid JSON request.']);
    }
    return $data;
}

try {
    if ($dbHost === 'YOUR_DATABASE_HOST' || $dbName === 'YOUR_DATABASE_NAME' || $dbUser === 'YOUR_DATABASE_USERNAME') {
        respond(503, ['error' => 'Database connection is not configured yet. Add your InfinityFree database details in api.php.']);
    }

    $pdo = new PDO(
        'mysql:host=' . $dbHost . ';dbname=' . $dbName . ';charset=utf8mb4',
        $dbUser,
        $dbPassword,
        [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES => false
        ]
    );
} catch (Throwable $error) {
    error_log('LezChat database connection error: ' . $error->getMessage());
    respond(503, ['error' => 'Could not connect to the chat database. Check the database details and schema setup.']);
}

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';

if ($method === 'POST') {
    $body = requestBody();
    $action = (string)($body['action'] ?? '');

    if ($action === 'create') {
        $alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        $insert = $pdo->prepare('INSERT INTO rooms (code) VALUES (?)');
        for ($attempt = 0; $attempt < 8; $attempt++) {
            $code = '';
            for ($i = 0; $i < 6; $i++) {
                $code .= $alphabet[random_int(0, strlen($alphabet) - 1)];
            }
            try {
                $insert->execute([$code]);
                respond(201, ['code' => $code]);
            } catch (PDOException $error) {
                if ($error->getCode() !== '23000') {
                    throw $error;
                }
            }
        }
        respond(503, ['error' => 'Could not create a unique room code. Please try again.']);
    }

    $code = strtoupper(trim((string)($body['code'] ?? '')));
    if (!roomCodeIsValid($code)) {
        respond(400, ['error' => 'Chat codes must contain six letters or numbers.']);
    }

    if ($action === 'join') {
        $query = $pdo->prepare('SELECT code FROM rooms WHERE code = ?');
        $query->execute([$code]);
        if (!$query->fetch()) {
            respond(404, ['error' => 'That chat room was not found. Check the code and try again.']);
        }
        respond(200, ['ok' => true]);
    }

    if ($action === 'signal') {
        $callId = (string)($body['callId'] ?? '');
        $senderId = (string)($body['senderId'] ?? '');
        $targetId = (string)($body['targetId'] ?? '');
        $type = (string)($body['type'] ?? '');
        $payload = (string)($body['payload'] ?? '{}');
        $allowedTypes = ['offer', 'answer', 'ice', 'hangup', 'reject', 'busy'];
        if (!preg_match('/^[a-f0-9]{32}$/', $callId) || !preg_match('/^[A-Za-z0-9_-]{16,80}$/', $senderId) || ($targetId !== '' && !preg_match('/^[A-Za-z0-9_-]{16,80}$/', $targetId)) || !in_array($type, $allowedTypes, true)) {
            respond(400, ['error' => 'Invalid call signal.']);
        }
        if (strlen($payload) > 500000 || json_decode($payload, true) === null && $payload !== 'null') {
            respond(400, ['error' => 'Invalid or oversized call data.']);
        }
        $roomQuery = $pdo->prepare('SELECT code FROM rooms WHERE code = ?');
        $roomQuery->execute([$code]);
        if (!$roomQuery->fetch()) {
            respond(404, ['error' => 'That chat room was not found.']);
        }
        $insert = $pdo->prepare('INSERT INTO call_signals (room_code, call_id, sender_id, target_id, signal_type, payload) VALUES (?, ?, ?, ?, ?, ?)');
        $insert->execute([$code, $callId, $senderId, $targetId, $type, $payload]);
        respond(201, ['ok' => true]);
    }

    if ($action === 'send') {
        $sender = trim((string)($body['sender'] ?? ''));
        $sender = function_exists('mb_substr') ? mb_substr($sender, 0, 32) : substr($sender, 0, 32);
        $text = trim((string)($body['text'] ?? ''));
        $imageData = (string)($body['imageData'] ?? '');
        $imageName = function_exists('mb_substr')
            ? mb_substr(trim((string)($body['imageName'] ?? '')), 0, 200)
            : substr(trim((string)($body['imageName'] ?? '')), 0, 200);

        if ($sender === '') {
            respond(400, ['error' => 'Enter your name before sending a message.']);
        }
        if (strlen($text) > 12000) {
            respond(400, ['error' => 'Messages must be 12,000 characters or fewer.']);
        }
        if ($text === '' && $imageData === '') {
            respond(400, ['error' => 'Write a message or attach an image.']);
        }

        if ($imageData !== '') {
            if (strlen($imageData) > 3000000 || !preg_match('/^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+\/=]+)$/', $imageData, $matches)) {
                respond(400, ['error' => 'Use a PNG, JPEG, GIF, or WebP image up to 2 MB.']);
            }
            $decodedImage = base64_decode($matches[2], true);
            if ($decodedImage === false || strlen($decodedImage) > 2097152) {
                respond(400, ['error' => 'Images must be 2 MB or smaller.']);
            }
        }

        $roomQuery = $pdo->prepare('SELECT code FROM rooms WHERE code = ?');
        $roomQuery->execute([$code]);
        if (!$roomQuery->fetch()) {
            respond(404, ['error' => 'That chat room was not found. Check the code and try again.']);
        }

        $insert = $pdo->prepare(
            'INSERT INTO messages (room_code, sender, message_text, image_data, image_name) VALUES (?, ?, ?, ?, ?)'
        );
        $insert->execute([$code, $sender, $text, $imageData, $imageName]);
        respond(201, ['ok' => true, 'id' => (int)$pdo->lastInsertId()]);
    }

    respond(400, ['error' => 'Unknown API action.']);
}

if ($method === 'GET') {
    $getAction = (string)($_GET['action'] ?? '');
    if (!in_array($getAction, ['messages', 'signals'], true)) {
        respond(400, ['error' => 'Unknown API action.']);
    }
    $code = strtoupper(trim((string)($_GET['code'] ?? '')));
    if (!roomCodeIsValid($code)) {
        respond(400, ['error' => 'Chat codes must contain six letters or numbers.']);
    }
    $after = filter_var($_GET['after'] ?? '0', FILTER_VALIDATE_INT);
    if ($after === false || $after < 0) {
        respond(400, ['error' => 'Invalid message cursor.']);
    }

    $roomQuery = $pdo->prepare('SELECT code FROM rooms WHERE code = ?');
    $roomQuery->execute([$code]);
    if (!$roomQuery->fetch()) {
        respond(404, ['error' => 'That chat room was not found. Check the code and try again.']);
    }

    if ($getAction === 'signals') {
        $signalQuery = $pdo->prepare('SELECT id, call_id, sender_id, target_id, signal_type, payload, created_at FROM call_signals WHERE room_code = ? AND id > ? ORDER BY id ASC LIMIT 200');
        $signalQuery->execute([$code, $after]);
        $signals = array_map(static function (array $row): array {
            return [
                'id' => (int)$row['id'],
                'callId' => $row['call_id'],
                'senderId' => $row['sender_id'],
                'targetId' => $row['target_id'],
                'type' => $row['signal_type'],
                'payload' => json_decode($row['payload'], true) ?? [],
                'time' => $row['created_at']
            ];
        }, $signalQuery->fetchAll());
        respond(200, ['signals' => $signals]);
    }

    $query = $pdo->prepare(
        'SELECT id, sender, message_text, image_data, image_name, created_at
         FROM messages WHERE room_code = ? AND id > ? ORDER BY id ASC LIMIT 100'
    );
    $query->execute([$code, $after]);
    $messages = array_map(static function (array $row): array {
        return [
            'id' => (int)$row['id'],
            'sender' => $row['sender'],
            'text' => $row['message_text'],
            'image' => $row['image_data'],
            'imageName' => $row['image_name'],
            'time' => $row['created_at']
        ];
    }, $query->fetchAll());
    respond(200, ['messages' => $messages]);
}

header('Allow: GET, POST');
respond(405, ['error' => 'This request method is not supported.']);
