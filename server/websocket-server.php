<?php
/**
 * WebSocket & HTTP Combined Server for MRIM Web Client
 *
 * Runs on port 3000 (configurable via PORT environment variable).
 * Serves static HTML/CSS/JS frontend files over HTTP GET
 * and upgrades connections to WebSocket for real-time MRIM communication.
 */

require_once __DIR__ . '/mrim-client.php';
require_once __DIR__ . '/openvk/OpenVKBridge.php';

class MRIMWebServer
{
    private $serverSocket;
    private array $clients = [];
    private array $config;
    private string $publicDir;
    private bool $running = true;
    private OpenVKBridge $openvkBridge;

    public function __construct(array $config)
    {
        $this->publicDir = realpath(__DIR__ . '/../public') ?: (__DIR__ . '/../public');
        $this->config = $config;
        $this->openvkBridge = new OpenVKBridge();
    }

    /**
     * Generate a UUID v4 string for WebSocket session tracking
     */
    private function generateUuid(): string
    {
        $data = random_bytes(16);
        $data[6] = chr(ord($data[6]) & 0x0f | 0x40);
        $data[8] = chr(ord($data[8]) & 0x3f | 0x80);
        return vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($data), 4));
    }

    /**
     * Start listening and enter the stream_select event loop
     */
    public function start(string $host = '0.0.0.0', int $port = 8080): void
    {
        $errno = 0;
        $errstr = '';
        $context = stream_context_create([
            'socket' => [
                'so_reuseaddr' => true,
                'so_reuseport' => true,
            ],
        ]);
        $this->serverSocket = @stream_socket_server(
            "tcp://$host:$port",
            $errno,
            $errstr,
            STREAM_SERVER_BIND | STREAM_SERVER_LISTEN,
            $context
        );

        if (!$this->serverSocket) {
            die("Fatal: Failed to bind HTTP/WebSocket server on $host:$port - $errstr ($errno)\n");
        }

        stream_set_blocking($this->serverSocket, false);
        echo "=========================================================\n";
        echo "  MRIM Web Client Server Started\n";
        echo "  HTTP/WebSocket listening on: http://$host:$port\n";
        echo "  Serving frontend from: {$this->publicDir}\n";
        echo "=========================================================\n";

        $this->loop();
    }

    /**
     * Main non-blocking stream_select loop
     */
    private function loop(): void
    {
        while ($this->running) {
            $readSockets = [$this->serverSocket];

            // Add all connected browser client sockets
            foreach ($this->clients as $id => $client) {
                if (is_resource($client['socket'])) {
                    $readSockets[] = $client['socket'];
                } else {
                    $this->closeClient($id);
                    continue;
                }

                // Add MRIM TCP socket for each specific WebSocket client if connected
                if (!empty($client['mrim_client'])) {
                    $mrimSock = $client['mrim_client']->getSocket();
                    if ($mrimSock && is_resource($mrimSock)) {
                        $readSockets[] = $mrimSock;
                    }
                }
            }

            $writeSockets = null;
            $exceptSockets = null;

            // Wait up to 200ms for activity
            $numReady = @stream_select($readSockets, $writeSockets, $exceptSockets, 0, 200000);

            // Periodically check ping intervals per client
            foreach ($this->clients as $client) {
                if (!empty($client['mrim_client'])) {
                    $client['mrim_client']->checkPing();
                }
            }

            if ($numReady === false) {
                // Interrupted system call
                continue;
            }

            if ($numReady > 0) {
                // 1. Check for new connections on HTTP/WebSocket server socket
                if (in_array($this->serverSocket, $readSockets, true)) {
                    $this->acceptNewClient();
                    $key = array_search($this->serverSocket, $readSockets, true);
                    unset($readSockets[$key]);
                }

                // 2. Check for incoming bytes from any active MRIM TCP sockets
                foreach ($this->clients as $id => $client) {
                    if (!empty($client['mrim_client'])) {
                        $mrimSock = $client['mrim_client']->getSocket();
                        if ($mrimSock && in_array($mrimSock, $readSockets, true)) {
                            $client['mrim_client']->readLoopStep();
                            $key = array_search($mrimSock, $readSockets, true);
                            if ($key !== false) {
                                unset($readSockets[$key]);
                            }
                        }
                    }
                }

                // 3. Process incoming HTTP requests or WebSocket frames from browsers
                foreach ($readSockets as $sock) {
                    $this->handleClientData($sock);
                }
            }
        }
    }

    /**
     * Accept a new incoming TCP connection from browser
     */
    private function acceptNewClient(): void
    {
        $newSocket = @stream_socket_accept($this->serverSocket, 0);
        if ($newSocket) {
            stream_set_blocking($newSocket, false);
            $id = (int) $newSocket;
            $sessionUuid = $this->generateUuid();

            $this->clients[$id] = [
                'socket'      => $newSocket,
                'is_websocket'=> false,
                'buffer'      => '',
                'session_uuid'=> $sessionUuid,
                'mrim_client' => null,
                'connected_at'=> time(),
            ];
        }
    }

    /**
     * Handle incoming data from browser socket (HTTP or WebSocket frame)
     */
    private function handleClientData($sock): void
    {
        $id = (int) $sock;
        if (!isset($this->clients[$id])) {
            return;
        }

        $data = @fread($sock, 8192);
        if ($data === false || ($data === '' && feof($sock))) {
            $this->closeClient($id);
            return;
        }

        if ($data === '') {
            return;
        }

        if (!$this->clients[$id]['is_websocket']) {
            $this->clients[$id]['buffer'] .= $data;
            if (strpos($this->clients[$id]['buffer'], "\r\n\r\n") !== false) {
                $this->processHttpRequest($id);
            }
        } else {
            $this->processWebSocketFrame($id, $data);
        }
    }

    /**
     * Process an HTTP request (static file or WebSocket upgrade)
     */
    private function processHttpRequest(int $id): void
    {
        $client = $this->clients[$id];
        $request = $client['buffer'];
        $sock = $client['socket'];

        // Check if browser is asking for WebSocket upgrade
        if (preg_match("/Sec-WebSocket-Key: (.*)\r\n/i", $request, $match)) {
            $key = trim($match[1]);
            $acceptKey = base64_encode(sha1($key . '258EAFA5-E914-47DA-95CA-C5AB0DC85B11', true));
            $upgradeResponse = "HTTP/1.1 101 Switching Protocols\r\n"
                             . "Upgrade: websocket\r\n"
                             . "Connection: Upgrade\r\n"
                             . "Sec-WebSocket-Accept: $acceptKey\r\n\r\n";

            @fwrite($sock, $upgradeResponse);
            $this->clients[$id]['is_websocket'] = true;
            $this->clients[$id]['buffer'] = '';
            $this->clients[$id]['ws_buffer'] = '';

            // Instantiate dedicated MRIMClient specifically bound to this WebSocket connection
            $mrimClient = new MRIMClient($this->config);
            
            $mrimClient->setEventCallback(function (string $event, array $data) use ($id) {
                $this->sendJsonToClient($id, ['type' => $event, 'data' => $data]);
            });

            $mrimClient->setLoggerCallback(function (string $msg, string $level) use ($id) {
                $line = "[" . date('H:i:s') . "] [$level] [WS ID: $id] $msg";
                echo $line . PHP_EOL;
                $this->sendJsonToClient($id, ['type' => 'log', 'data' => ['message' => $msg, 'level' => $level]]);
            });

            $this->clients[$id]['mrim_client'] = $mrimClient;

            $wsUuid = $this->clients[$id]['session_uuid'];
            $mrimHash = spl_object_id($mrimClient);
            echo "[DEBUG] Established WebSocket connection [WS ID: $id, Session UUID: $wsUuid] with dedicated MRIMClient [Hash: $mrimHash]\n";

            // Immediately send current MRIM status & contacts for this specific client
            $this->sendJsonToClient($id, [
                'type' => 'init_state',
                'data' => [
                    'mrim_state' => $mrimClient->getState(),
                    'contacts'   => array_values($mrimClient->getContacts()),
                    'my_email'   => $mrimClient->getEmail(),
                ]
            ]);
            return;
        }

        // Standard HTTP request for frontend files or OpenVK API
        $firstLine = explode("\r\n", $request)[0] ?? '';
        $httpMethod = 'GET';
        $fullUri = '/index.html';
        if (preg_match('/^([A-Z]+)\s+([^\s]+)/i', $firstLine, $matches)) {
            $httpMethod = strtoupper($matches[1]);
            $fullUri = $matches[2];
        }

        $parsedUrl = parse_url($fullUri);
        $path = $parsedUrl['path'] ?? '/index.html';
        if ($path === '' || $path === '/') {
            $path = '/index.html';
        }

        // OpenVK API Endpoint Router
        if (str_starts_with($path, '/api/openvk/')) {
            $endpoint = rtrim(substr($path, strlen('/api/openvk/')), '/');
            $queryString = $parsedUrl['query'] ?? '';
            $this->handleOpenVKApiRequest($id, $httpMethod, $endpoint, $queryString, $request);
            return;
        }

        // Avatar proxy handler for mrim.su avatars
        if (preg_match('#^/avatar/([^/]+)/([^/]+)#i', $path, $avatarMatches)) {
            $domain = rawurldecode($avatarMatches[1]);
            $username = rawurldecode($avatarMatches[2]);
            $fullEmail = strtolower($username . '@' . $domain);

            $targetUrl = "http://obraz.mrim.su/" . rawurlencode($domain) . "/" . rawurlencode($username) . "/_mrimavatar";

            $ctx = stream_context_create([
                'http' => [
                    'method'  => 'GET',
                    'timeout' => 5,
                    'header'  => "User-Agent: MRIMWebClient/1.0\r\n",
                ],
            ]);

            $imgData = @file_get_contents($targetUrl, false, $ctx);
            $contentType = 'image/jpeg';

            if ($imgData === false || strlen($imgData) <= 100) {
                $initial = strtoupper(mb_substr($username, 0, 1, 'UTF-8'));
                if (!$initial || !preg_match('/[A-Z0-9А-Я]/u', $initial)) {
                    $initial = '?';
                }

                $colors = ['#3b5998', '#0066cc', '#0088cc', '#2b579a', '#1e88e5', '#3949ab', '#5e35b1', '#00897b', '#43a047'];
                $colorIndex = abs(crc32($fullEmail)) % count($colors);
                $bgColor = $colors[$colorIndex];

                $svg = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" viewBox="0 0 100 100">'
                     . '<rect width="100" height="100" rx="50" fill="' . $bgColor . '"/>'
                     . '<text x="50" y="50" font-family="Arial, sans-serif" font-size="48" font-weight="bold" fill="#ffffff" text-anchor="middle" dominant-baseline="central">' . htmlspecialchars($initial) . '</text>'
                     . '</svg>';

                $imgData = $svg;
                $contentType = 'image/svg+xml';
            }

            $response = "HTTP/1.1 200 OK\r\n"
                      . "Content-Type: " . $contentType . "\r\n"
                      . "Cache-Control: public, max-age=86400\r\n"
                      . "Access-Control-Allow-Origin: *\r\n"
                      . "Content-Length: " . strlen($imgData) . "\r\n"
                      . "Connection: close\r\n\r\n"
                      . $imgData;

            @fwrite($sock, $response);
            $this->closeClient($id);
            return;
        }

        $realPublicDir = rtrim(realpath($this->publicDir) ?: $this->publicDir, DIRECTORY_SEPARATOR) . DIRECTORY_SEPARATOR;
        $filePath = realpath($this->publicDir . $path);
        if ($filePath && strpos($filePath, $realPublicDir) === 0 && is_file($filePath)) {
            $ext = strtolower(pathinfo($filePath, PATHINFO_EXTENSION));
            $mimeTypes = [
                'html'        => 'text/html; charset=utf-8',
                'css'         => 'text/css; charset=utf-8',
                'js'          => 'application/javascript; charset=utf-8',
                'json'        => 'application/json; charset=utf-8',
                'webmanifest' => 'application/manifest+json; charset=utf-8',
                'svg'         => 'image/svg+xml; charset=utf-8',
                'ico'         => 'image/x-icon',
                'png'         => 'image/png',
                'gif'         => 'image/gif',
                'jpg'         => 'image/jpeg',
                'jpeg'        => 'image/jpeg',
                'wav'         => 'audio/wav',
                'mp3'         => 'audio/mpeg',
                'ogg'         => 'audio/ogg',
            ];
            $contentType = $mimeTypes[$ext] ?? 'application/octet-stream';
            $content = file_get_contents($filePath);

            $response = "HTTP/1.1 200 OK\r\n"
                      . "Content-Type: $contentType\r\n"
                      . "Cache-Control: no-cache, no-store, must-revalidate\r\n"
                      . "Content-Length: " . strlen($content) . "\r\n"
                      . "Connection: close\r\n\r\n"
                      . $content;
        } else {
            $body = "<h1>404 Not Found</h1><p>File not found: " . htmlspecialchars($path) . "</p>";
            $response = "HTTP/1.1 404 Not Found\r\n"
                      . "Content-Type: text/html; charset=utf-8\r\n"
                      . "Content-Length: " . strlen($body) . "\r\n"
                      . "Connection: close\r\n\r\n"
                      . $body;
        }

        @fwrite($sock, $response);
        $this->closeClient($id);
    }

    /**
     * Handle incoming OpenVK Bridge HTTP API requests (/api/openvk/*)
     */
    private function handleOpenVKApiRequest(int $id, string $method, string $endpoint, string $queryString, string $rawRequest): void
    {
        $sock = $this->clients[$id]['socket'];

        // Handle CORS preflight
        if ($method === 'OPTIONS') {
            $corsResponse = "HTTP/1.1 204 No Content\r\n"
                          . "Access-Control-Allow-Origin: *\r\n"
                          . "Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n"
                          . "Access-Control-Allow-Headers: Content-Type, Authorization\r\n"
                          . "Connection: close\r\n\r\n";
            @fwrite($sock, $corsResponse);
            $this->closeClient($id);
            return;
        }

        $result = ['success' => false, 'error' => 'Unknown endpoint'];
        $statusCode = 200;

        switch ($endpoint) {
            case 'status':
                parse_str($queryString, $queryParams);
                $clientId = (string) ($queryParams['client_id'] ?? '');
                $email = strtolower(trim((string) ($queryParams['email'] ?? ($queryParams['mrim_email'] ?? ''))));

                $result = $this->openvkBridge->getStatus($clientId);
                if ((!$result['success'] || !$result['linked']) && $email) {
                    $emailResult = $this->openvkBridge->getStatus($email);
                    if ($emailResult['success'] && $emailResult['linked']) {
                        $result = $emailResult;
                        if ($clientId && $this->openvkBridge->getStorage()->isValidClientId($clientId) && !empty($result['openvk_user_id'])) {
                            $this->openvkBridge->getStorage()->set($clientId, (int) $result['openvk_user_id']);
                        }
                    }
                }
                if (!$result['success'] && isset($result['error'])) {
                    $statusCode = 400;
                }
                break;

            case 'acquire':
                if ($method !== 'POST') {
                    $statusCode = 405;
                    $result = ['success' => false, 'error' => 'Method Not Allowed. Use POST.'];
                    break;
                }

                $bodyPos = strpos($rawRequest, "\r\n\r\n");
                $body = $bodyPos !== false ? substr($rawRequest, $bodyPos + 4) : '';
                $json = json_decode($body, true);
                if (!is_array($json)) {
                    $statusCode = 400;
                    $result = ['success' => false, 'error' => 'Invalid JSON body'];
                    break;
                }

                $clientId = (string) ($json['client_id'] ?? '');
                $mrimEmail = isset($json['mrim_email']) ? (string) $json['mrim_email'] : (isset($json['email']) ? (string) $json['email'] : null);
                $username = (string) ($json['username'] ?? ($json['login'] ?? ''));
                $password = (string) ($json['password'] ?? '');
                $openvkUrl = isset($json['openvk_url']) ? (string) $json['openvk_url'] : null;

                $result = $this->openvkBridge->acquireAndLink($clientId, $username, $password, $openvkUrl, $mrimEmail);
                if (!$result['success']) {
                    $statusCode = 400;
                }
                break;

            case 'link':
                if ($method !== 'POST') {
                    $statusCode = 405;
                    $result = ['success' => false, 'error' => 'Method Not Allowed. Use POST.'];
                    break;
                }

                // Extract body
                $bodyPos = strpos($rawRequest, "\r\n\r\n");
                $body = $bodyPos !== false ? substr($rawRequest, $bodyPos + 4) : '';
                $json = json_decode($body, true);
                if (!is_array($json)) {
                    $statusCode = 400;
                    $result = ['success' => false, 'error' => 'Invalid JSON body'];
                    break;
                }

                $clientId = (string) ($json['client_id'] ?? '');
                $mrimEmail = isset($json['mrim_email']) ? (string) $json['mrim_email'] : (isset($json['email']) ? (string) $json['email'] : null);
                $token = (string) ($json['token'] ?? '');
                $openvkUrl = isset($json['openvk_url']) ? (string) $json['openvk_url'] : null;

                $result = $this->openvkBridge->linkWithToken($clientId, $token, $openvkUrl, $mrimEmail);
                if (!$result['success']) {
                    $statusCode = 400;
                }
                break;

            case 'unlink':
                if ($method !== 'POST') {
                    $statusCode = 405;
                    $result = ['success' => false, 'error' => 'Method Not Allowed. Use POST.'];
                    break;
                }

                $bodyPos = strpos($rawRequest, "\r\n\r\n");
                $body = $bodyPos !== false ? substr($rawRequest, $bodyPos + 4) : '';
                $json = json_decode($body, true);
                if (!is_array($json)) {
                    $statusCode = 400;
                    $result = ['success' => false, 'error' => 'Invalid JSON body'];
                    break;
                }

                $clientId = (string) ($json['client_id'] ?? '');
                $mrimEmail = isset($json['mrim_email']) ? (string) $json['mrim_email'] : (isset($json['email']) ? (string) $json['email'] : null);

                $result = $this->openvkBridge->unlink($clientId);
                if ($mrimEmail && $this->openvkBridge->getStorage()->isValidClientId($mrimEmail)) {
                    $this->openvkBridge->unlink($mrimEmail);
                }
                break;

            case 'contacts':
                $emails = [];
                if ($method === 'POST') {
                    $bodyPos = strpos($rawRequest, "\r\n\r\n");
                    $body = $bodyPos !== false ? substr($rawRequest, $bodyPos + 4) : '';
                    $json = json_decode($body, true);
                    if (is_array($json) && !empty($json['emails']) && is_array($json['emails'])) {
                        $emails = $json['emails'];
                    }
                } else {
                    parse_str($queryString, $queryParams);
                    if (!empty($queryParams['emails'])) {
                        $emails = is_array($queryParams['emails']) ? $queryParams['emails'] : explode(',', (string) $queryParams['emails']);
                    }
                }

                $resolved = [];
                $allStorage = $this->openvkBridge->getStorage()->getAll();

                if (empty($emails)) {
                    foreach ($allStorage as $key => $uid) {
                        if (str_contains($key, '@')) {
                            $profile = $this->openvkBridge->fetchUserProfile((int) $uid);
                            if ($profile) {
                                $resolved[$key] = [
                                    'openvk_user_id' => $uid,
                                    'username'       => $profile['username'] ?? ('id' . $uid),
                                    'full_name'      => $profile['full_name'] ?? null,
                                    'first_name'     => $profile['first_name'] ?? null,
                                    'last_name'      => $profile['last_name'] ?? null,
                                    'avatar'         => $profile['avatar'] ?? null,
                                ];
                            }
                        }
                    }
                } else {
                    foreach ($emails as $email) {
                        $cleanE = strtolower(trim((string) $email));
                        if (isset($allStorage[$cleanE])) {
                            $uid = (int) $allStorage[$cleanE];
                            $profile = $this->openvkBridge->fetchUserProfile($uid);
                            if ($profile) {
                                $resolved[$cleanE] = [
                                    'openvk_user_id' => $uid,
                                    'username'       => $profile['username'] ?? ('id' . $uid),
                                    'full_name'      => $profile['full_name'] ?? null,
                                    'first_name'     => $profile['first_name'] ?? null,
                                    'last_name'      => $profile['last_name'] ?? null,
                                    'avatar'         => $profile['avatar'] ?? null,
                                ];
                            }
                        }
                    }
                }

                $result = [
                    'success'  => true,
                    'contacts' => $resolved,
                ];
                break;

            default:
                $statusCode = 404;
                $result = ['success' => false, 'error' => 'Endpoint not found'];
                break;
        }

        $jsonOutput = json_encode($result, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        $statusText = $statusCode === 200 ? '200 OK' : ($statusCode === 400 ? '400 Bad Request' : ($statusCode === 404 ? '404 Not Found' : '500 Internal Server Error'));

        $httpResponse = "HTTP/1.1 {$statusText}\r\n"
                      . "Content-Type: application/json; charset=utf-8\r\n"
                      . "Access-Control-Allow-Origin: *\r\n"
                      . "Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n"
                      . "Access-Control-Allow-Headers: Content-Type, Authorization\r\n"
                      . "Cache-Control: no-cache, no-store, must-revalidate\r\n"
                      . "Content-Length: " . strlen($jsonOutput) . "\r\n"
                      . "Connection: close\r\n\r\n"
                      . $jsonOutput;

        @fwrite($sock, $httpResponse);
        $this->closeClient($id);
    }

    /**
     * Decode RFC 6455 WebSocket frames from browser buffer
     */
    private function processWebSocketFrame(int $id, string $data): void
    {
        if (!isset($this->clients[$id])) {
            return;
        }

        $this->clients[$id]['ws_buffer'] .= $data;
        $buf = &$this->clients[$id]['ws_buffer'];

        while (strlen($buf) >= 2) {
            $firstByte = ord($buf[0]);
            $secondByte = ord($buf[1]);

            $opcode = $firstByte & 0x0F;
            $isMasked = ($secondByte & 0x80) !== 0;
            $payloadLen = $secondByte & 0x7F;

            $offset = 2;

            if ($payloadLen === 126) {
                if (strlen($buf) < 4) break;
                $payloadLen = unpack('n', substr($buf, 2, 2))[1];
                $offset = 4;
            } elseif ($payloadLen === 127) {
                if (strlen($buf) < 10) break;
                // Read 64-bit integer length
                $p = unpack('N2', substr($buf, 2, 8));
                $payloadLen = ($p[1] << 32) | $p[2];
                $offset = 10;
            }

            $maskLen = $isMasked ? 4 : 0;
            $totalLen = $offset + $maskLen + $payloadLen;

            if (strlen($buf) < $totalLen) {
                // Wait for more bytes
                break;
            }

            $frameData = substr($buf, 0, $totalLen);
            $buf = substr($buf, $totalLen);

            // Handle connection close opcode
            if ($opcode === 0x08) {
                $this->closeClient($id);
                return;
            }

            // Ping control frame -> send Pong
            if ($opcode === 0x09) {
                $pongHeader = pack('CC', 0x8A, $payloadLen);
                $pongMask = $maskLen ? substr($frameData, $offset, 4) : '';
                $pongPayload = substr($frameData, $offset + $maskLen, $payloadLen);
                if ($isMasked) {
                    $unmaskedPong = '';
                    for ($i = 0; $i < $payloadLen; $i++) {
                        $unmaskedPong .= chr(ord($pongPayload[$i]) ^ ord($pongMask[$i % 4]));
                    }
                    $pongPayload = $unmaskedPong;
                }
                @fwrite($this->clients[$id]['socket'], $pongHeader . $pongPayload);
                continue;
            }

            $mask = $isMasked ? substr($frameData, $offset, 4) : '';
            $rawPayload = substr($frameData, $offset + $maskLen, $payloadLen);

            $unmasked = '';
            if ($isMasked) {
                for ($i = 0; $i < $payloadLen; $i++) {
                    $unmasked .= chr(ord($rawPayload[$i]) ^ ord($mask[$i % 4]));
                }
            } else {
                $unmasked = $rawPayload;
            }

            $command = json_decode($unmasked, true);
            if (is_array($command)) {
                $this->handleBrowserCommand($id, $command);
            }
        }
    }

    /**
     * Handle actions sent from JavaScript in browser
     */
    private function handleBrowserCommand(int $clientId, array $command): void
    {
        if (!isset($this->clients[$clientId])) {
            return;
        }

        $clientInfo = $this->clients[$clientId];
        /** @var MRIMClient|null $mrimClient */
        $mrimClient = $clientInfo['mrim_client'] ?? null;
        $wsUuid = $clientInfo['session_uuid'] ?? 'unknown';

        if (!$mrimClient) {
            echo "[SECURITY ERROR] No MRIMClient instance associated with WS ID: $clientId\n";
            return;
        }

        $action = $command['action'] ?? '';
        $mrimHash = spl_object_id($mrimClient);
        $authenticatedEmail = $mrimClient->getEmail();

        switch ($action) {
            case 'login':
                $email = trim($command['email'] ?? '');
                $password = (string) ($command['password'] ?? '');
                $status = (int) ($command['status'] ?? MRIMProtocol::STATUS_ONLINE);

                if ($email === '' || $password === '') {
                    $this->sendJsonToClient($clientId, [
                        'type' => 'login_error',
                        'data' => ['reason' => 'Please enter both email and password']
                    ]);
                    return;
                }

                // Ensure any previous session on this connection is cleanly closed first
                if ($mrimClient->getState() !== 'disconnected') {
                    $mrimClient->disconnect();
                }

                echo "[DEBUG] Login command received [WS ID: $clientId, Session UUID: $wsUuid, Login: $email, MRIMClient Hash: $mrimHash]\n";
                $this->sendJsonToClient($clientId, ['type' => 'status_log', 'data' => ['message' => "Connecting to MRIM as $email..."]]);
                $mrimClient->connect($email, $password, $status);
                break;

            case 'send_message':
                $to = trim($command['to'] ?? '');
                $text = (string) ($command['text'] ?? '');

                // Verify sender authentication and log details
                $mrimState = $mrimClient->getState();
                $ownerMatch = ($mrimState === 'authenticated' && $authenticatedEmail !== '');

                echo "[DEBUG] send_message attempt:\n"
                   . "  - WS ID: $clientId\n"
                   . "  - Session UUID: $wsUuid\n"
                   . "  - Claimed/Auth Login: " . ($authenticatedEmail !== '' ? $authenticatedEmail : 'unauthenticated') . "\n"
                   . "  - MRIMClient Hash (spl_object_id): $mrimHash\n"
                   . "  - Owner Match: " . ($ownerMatch ? 'YES' : 'NO') . "\n"
                   . "  - Recipient: $to\n";

                if ($to !== '' && $text !== '') {
                    if ($mrimState !== 'authenticated') {
                        echo "[SECURITY REJECTION] Cannot send message: WS ID $clientId is not authenticated in MRIM.\n";
                        $this->sendJsonToClient($clientId, [
                            'type' => 'log',
                            'data' => ['message' => 'Error: You must be logged in to send messages.', 'level' => 'error']
                        ]);
                        return;
                    }

                    $sent = $mrimClient->sendMessage($to, $text);
                    if ($sent) {
                        // Echo sent message strictly back to THIS browser WebSocket client only
                        $this->sendJsonToClient($clientId, [
                            'type' => 'message_sent',
                            'data' => [
                                'to'   => $to,
                                'text' => $text,
                                'timestamp' => time(),
                            ]
                        ]);
                    }
                }
                break;

            case 'authorize_contact':
                $email = trim($command['email'] ?? '');
                if ($email !== '' && $mrimClient->getState() === 'authenticated') {
                    $mrimClient->authorizeContact($email);
                }
                break;

            case 'add_contact':
                $email = trim($command['email'] ?? '');
                $nickname = trim($command['nickname'] ?? '');
                if ($email !== '' && $mrimClient->getState() === 'authenticated') {
                    $mrimClient->addContact($email, $nickname);
                }
                break;

            case 'request_authorization':
                $email = trim($command['email'] ?? '');
                $reason = trim($command['reason'] ?? '');
                if ($email !== '' && $mrimClient->getState() === 'authenticated') {
                    $mrimClient->requestAuthorization($email, $reason);
                }
                break;

            case 'send_wakeup':
                $to = trim($command['to'] ?? '');
                if ($to !== '' && $mrimClient && $mrimClient->getState() === 'authenticated') {
                    $mrimClient->sendWakeUp($to);
                }
                break;

            case 'reconnect':
                $mrimClient->reconnect();
                break;

            case 'logout':
                $mrimClient->disconnect();
                $this->sendJsonToClient($clientId, ['type' => 'logout', 'data' => ['reason' => 'User requested logout']]);
                break;

            case 'ping':
                $mrimClient->sendPing();
                break;

            default:
                break;
        }
    }

    /**
     * Encode and send RFC 6455 WebSocket JSON frame to one client
     */
    private function sendJsonToClient(int $id, array $payload): void
    {
        if (!isset($this->clients[$id]) || !$this->clients[$id]['is_websocket']) {
            return;
        }

        $cleanPayload = MRIMProtocol::cleanArrayForJson($payload);
        $json = json_encode($cleanPayload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        $len = strlen($json);

        if ($len <= 125) {
            $header = pack('CC', 0x81, $len);
        } elseif ($len <= 65535) {
            $header = pack('CCn', 0x81, 126, $len);
        } else {
            $header = pack('CCJ', 0x81, 127, $len);
        }

        @fwrite($this->clients[$id]['socket'], $header . $json);
    }

    /**
     * Close browser socket connection and completely clean up MRIMClient instance
     */
    private function closeClient(int $id): void
    {
        if (isset($this->clients[$id])) {
            $wsUuid = $this->clients[$id]['session_uuid'] ?? 'unknown';
            /** @var MRIMClient|null $mrimClient */
            $mrimClient = $this->clients[$id]['mrim_client'] ?? null;

            if ($mrimClient) {
                $mrimHash = spl_object_id($mrimClient);
                $email = $mrimClient->getEmail();
                echo "[DEBUG] Destroying MRIMClient instance [Hash: $mrimHash, Login: $email] for disconnected WebSocket [WS ID: $id, Session UUID: $wsUuid]\n";
                $mrimClient->disconnect();
                $this->clients[$id]['mrim_client'] = null;
            }

            @fclose($this->clients[$id]['socket']);
            unset($this->clients[$id]);
            echo "[DEBUG] WebSocket connection [WS ID: $id, Session UUID: $wsUuid] closed and purged.\n";
        }
    }
}

// Entry point: Start WebSocket server when executed from command line
if (php_sapi_name() === 'cli' && basename(__FILE__) === basename($_SERVER['SCRIPT_FILENAME'] ?? '')) {
    $config = require __DIR__ . '/../config.php';
    $server = new MRIMWebServer($config);
    $server->start('0.0.0.0', $config['server_port']);
}
