<?php
declare(strict_types=1);

require_once __DIR__ . '/OpenVKStorage.php';

/**
 * OpenVKBridge
 *
 * Business logic layer for OpenVK user identification and account linking.
 * Verifies authenticity with the remote OpenVK API before saving links.
 */
class OpenVKBridge
{
    private OpenVKStorage $storage;
    private string $defaultOpenVKUrl;

    public function __construct(?OpenVKStorage $storage = null, string $defaultOpenVKUrl = 'https://openvk.su')
    {
        $this->storage = $storage ?? new OpenVKStorage();
        $this->defaultOpenVKUrl = rtrim($defaultOpenVKUrl, '/');
    }

    /**
     * Get instance of storage
     */
    public function getStorage(): OpenVKStorage
    {
        return $this->storage;
    }

    /**
     * Check if client_id has an active OpenVK link
     */
    public function isLinked(string $clientId): bool
    {
        return $this->storage->has($clientId);
    }

    /**
     * Get link status for client_id
     * Returns:
     * [
     *   'success'        => true,
     *   'linked'         => bool,
     *   'openvk_user_id' => int|null,
     *   'username'       => string|null,
     * ]
     */
    public function getStatus(string $clientId): array
    {
        $cleanId = trim($clientId);
        if (!$this->storage->isValidClientId($cleanId)) {
            return [
                'success' => false,
                'error'   => 'Invalid client_id format',
                'linked'  => false,
            ];
        }

        $userId = $this->storage->get($cleanId);
        if ($userId === null) {
            return [
                'success'        => true,
                'linked'         => false,
                'openvk_user_id' => null,
                'username'       => null,
                'first_name'     => null,
                'last_name'      => null,
                'full_name'      => null,
                'avatar'         => null,
            ];
        }

        $profile = $this->fetchUserProfile($userId);

        return [
            'success'        => true,
            'linked'         => true,
            'openvk_user_id' => $userId,
            'username'       => $profile['username'] ?? ('id' . $userId),
            'first_name'     => $profile['first_name'] ?? null,
            'last_name'      => $profile['last_name'] ?? null,
            'full_name'      => $profile['full_name'] ?? null,
            'screen_name'    => $profile['screen_name'] ?? null,
            'avatar'         => $profile['avatar'] ?? null,
            'photo_100'      => $profile['photo_100'] ?? null,
            'photo_200'      => $profile['photo_200'] ?? null,
        ];
    }

    /**
     * Acquire access token using login and password (from OVK2TG) and link client_id
     */
    public function acquireAndLink(string $clientId, string $username, string $password, ?string $openvkBaseUrl = null, ?string $mrimEmail = null): array
    {
        $cleanId = trim($clientId);
        $cleanEmail = $mrimEmail ? strtolower(trim($mrimEmail)) : '';

        if (!$this->storage->isValidClientId($cleanId) && (!$cleanEmail || !$this->storage->isValidClientId($cleanEmail))) {
            $password = null;
            unset($password);
            return [
                'success' => false,
                'error'   => 'Invalid client_id or email format',
                'linked'  => false,
            ];
        }

        $cleanUsername = trim($username);
        if ($cleanUsername === '' || $password === '') {
            $password = null;
            unset($password);
            return [
                'success' => false,
                'error'   => 'Введите логин/email и пароль OpenVK',
                'linked'  => false,
            ];
        }

        $rawUrl = trim($openvkBaseUrl ?: $this->defaultOpenVKUrl);
        if (!preg_match('~^https?://~i', $rawUrl)) {
            $rawUrl = 'https://' . $rawUrl;
        }

        $cleanBase = preg_replace('~\/(api|method)\/?$~i', '', rtrim($rawUrl, '/'));
        if (empty($cleanBase)) {
            $cleanBase = 'https://openvk.su';
        }

        $encodedU = urlencode($cleanUsername);
        $encodedP = urlencode($password);

        $baseCandidates = [$cleanBase];
        if (strpos($cleanBase, 'openvk.su') !== false) {
            $baseCandidates[] = str_replace('openvk.su', 'openvk.org', $cleanBase);
        } elseif (strpos($cleanBase, 'openvk.org') !== false) {
            $baseCandidates[] = str_replace('openvk.org', 'openvk.su', $cleanBase);
        }

        $endpoints = [];
        foreach ($baseCandidates as $b) {
            $endpoints[] = ['url' => $b . '/token?grant_type=password&username=' . $encodedU . '&password=' . $encodedP, 'post' => ['grant_type' => 'password', 'username' => $cleanUsername, 'password' => $password]];
            $endpoints[] = ['url' => $b . '/token?grant_type=password', 'post' => ['grant_type' => 'password', 'username' => $cleanUsername, 'password' => $password]];
            $endpoints[] = ['url' => $b . '/token', 'post' => ['grant_type' => 'password', 'username' => $cleanUsername, 'password' => $password]];
            $endpoints[] = ['url' => $b . '/token', 'post' => ['grant_type' => 'password', 'username' => $cleanUsername, 'password' => $password, 'client_id' => '1']];
            $endpoints[] = ['url' => $b . '/token', 'post' => ['grant_type' => 'password', 'username' => $cleanUsername, 'password' => $password, 'client_id' => '2274003', 'client_secret' => 'hHbZxrka2uZ6jB1inYsH']];
            $endpoints[] = ['url' => $b . '/token', 'post' => ['grant_type' => 'password', 'username' => $cleanUsername, 'password' => $password, 'client_id' => '2685278', 'client_secret' => 'lxhD8ODtqqbhNpzRkiRH']];
            $endpoints[] = ['url' => $b . '/oauth/token', 'post' => ['grant_type' => 'password', 'username' => $cleanUsername, 'password' => $password]];
            $endpoints[] = ['url' => $b . '/method/token?grant_type=password&username=' . $encodedU . '&password=' . $encodedP, 'post' => ['grant_type' => 'password', 'username' => $cleanUsername, 'password' => $password]];
        }

        $password = null;
        unset($password);

        $lastError = 'Не удалось связаться с сервером OpenVK или неверные имя пользователя / пароль.';
        $responseData = null;

        foreach ($endpoints as $reqItem) {
            $endpointUrl = $reqItem['url'];
            $postData = $reqItem['post'];

            $ch = curl_init();
            curl_setopt($ch, CURLOPT_URL, $endpointUrl);
            curl_setopt($ch, CURLOPT_POST, true);
            curl_setopt($ch, CURLOPT_POSTFIELDS, http_build_query($postData));
            curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
            curl_setopt($ch, CURLOPT_FOLLOWLOCATION, true);
            curl_setopt($ch, CURLOPT_POSTREDIR, 7);
            curl_setopt($ch, CURLOPT_TIMEOUT, 10);
            curl_setopt($ch, CURLOPT_SSL_VERIFYPEER, false);
            curl_setopt($ch, CURLOPT_SSL_VERIFYHOST, 0);
            curl_setopt($ch, CURLOPT_USERAGENT, 'MRIMWebClient-OpenVKBridge/1.0');

            $rawResponse = curl_exec($ch);
            $curlErr = curl_error($ch);
            curl_close($ch);

            if ($curlErr || empty($rawResponse)) {
                if ($curlErr) $lastError = 'Ошибка сети: ' . $curlErr;
                continue;
            }

            $decoded = json_decode($rawResponse, true);
            if (!$decoded || !is_array($decoded)) {
                continue;
            }

            $token = $decoded['access_token'] ?? ($decoded['response']['access_token'] ?? '');
            $userId = (int) ($decoded['user_id'] ?? ($decoded['response']['user_id'] ?? 0));

            if (!empty($token)) {
                $responseData = [
                    'access_token' => $token,
                    'user_id'      => $userId,
                ];
                break;
            }

            if (isset($decoded['error_code']) || isset($decoded['error'])) {
                $errCode = $decoded['error_code'] ?? ($decoded['error']['error_code'] ?? 0);
                $errMsg  = $decoded['error_msg']  ?? ($decoded['error']['error_msg']  ?? (is_string($decoded['error'] ?? null) ? $decoded['error'] : ''));

                if ($errCode == 28 || stripos($errMsg, 'username') !== false || stripos($errMsg, 'password') !== false || stripos($errMsg, 'invalid') !== false) {
                    return [
                        'success' => false,
                        'error'   => 'Неверный логин или пароль в OpenVK.',
                        'linked'  => false,
                    ];
                }

                $lastError = 'Ошибка OpenVK: ' . ($errMsg ?: 'Ошибка авторизации');
            }
        }

        if (!$responseData) {
            return [
                'success' => false,
                'error'   => $lastError,
                'linked'  => false,
            ];
        }

        return $this->linkWithToken($cleanId, $responseData['access_token'], $cleanBase, $cleanEmail);
    }

    /**
     * Verify OpenVK token against OpenVK API and link client_id -> verified openvk_user_id
     *
     * @param string $clientId UUID of MRIM Web Client
     * @param string $token Access token issued by OpenVK
     * @param string|null $openvkBaseUrl Base URL of OpenVK instance (defaults to https://openvk.su)
     * @param string|null $mrimEmail Optional MRIM email to link simultaneously
     * @return array Result of verification and linking
     */
    public function linkWithToken(string $clientId, string $token, ?string $openvkBaseUrl = null, ?string $mrimEmail = null): array
    {
        $cleanId = trim($clientId);
        $cleanEmail = $mrimEmail ? strtolower(trim($mrimEmail)) : '';

        if (!$this->storage->isValidClientId($cleanId) && (!$cleanEmail || !$this->storage->isValidClientId($cleanEmail))) {
            return [
                'success' => false,
                'error'   => 'Invalid client_id or email format',
                'linked'  => false,
            ];
        }

        $cleanToken = trim($token);
        if ($cleanToken === '') {
            return [
                'success' => false,
                'error'   => 'Access token is required',
                'linked'  => false,
            ];
        }

        $rawUrl = trim($openvkBaseUrl ?: $this->defaultOpenVKUrl);
        if (!preg_match('~^https?://~i', $rawUrl)) {
            $rawUrl = 'https://' . $rawUrl;
        }
        $baseUrl = rtrim($rawUrl, '/');

        // Call OpenVK API to verify token and fetch genuine user identity
        $verification = $this->verifyTokenWithOpenVK($baseUrl, $cleanToken);
        if (!$verification['success']) {
            return [
                'success' => false,
                'error'   => $verification['error'] ?? 'Token verification failed with OpenVK API',
                'linked'  => false,
            ];
        }

        $userId = (int) $verification['user_id'];
        if ($userId <= 0) {
            return [
                'success' => false,
                'error'   => 'OpenVK returned invalid user ID',
                'linked'  => false,
            ];
        }

        // Save authenticated link to persistent JSON storage
        if ($this->storage->isValidClientId($cleanId)) {
            $this->storage->set($cleanId, $userId);
        }
        if ($cleanEmail && $this->storage->isValidClientId($cleanEmail)) {
            $this->storage->set($cleanEmail, $userId);
        }

        $profile = $this->fetchUserProfile($userId, $baseUrl);

        return [
            'success'        => true,
            'linked'         => true,
            'openvk_user_id' => $userId,
            'username'       => $profile['username'] ?? ($verification['username'] ?? ('id' . $userId)),
            'first_name'     => $profile['first_name'] ?? ($verification['first_name'] ?? null),
            'last_name'      => $profile['last_name'] ?? ($verification['last_name'] ?? null),
            'full_name'      => $profile['full_name'] ?? ($verification['first_name'] ? trim($verification['first_name'] . ' ' . ($verification['last_name'] ?? '')) : ('id' . $userId)),
            'screen_name'    => $profile['screen_name'] ?? ($verification['screen_name'] ?? null),
            'avatar'         => $profile['avatar'] ?? null,
            'photo_100'      => $profile['photo_100'] ?? null,
            'photo_200'      => $profile['photo_200'] ?? null,
            'openvk_url'     => $baseUrl,
        ];
    }

    /**
     * Remove link for client_id
     */
    public function unlink(string $clientId): array
    {
        $cleanId = trim($clientId);
        if (!$this->storage->isValidClientId($cleanId)) {
            return [
                'success' => false,
                'error'   => 'Invalid client_id format',
            ];
        }

        $removed = $this->storage->remove($cleanId);
        return [
            'success' => $removed,
            'linked'  => false,
        ];
    }

    /**
     * Verify token by querying OpenVK API:
     * 1) /method/users.get?access_token=...&v=5.131
     * 2) fallback: /method/account.getProfileInfo?access_token=...&v=5.131
     */
    private function verifyTokenWithOpenVK(string $baseUrl, string $token): array
    {
        $apiUrl = $baseUrl . '/method/users.get?access_token=' . urlencode($token) . '&v=5.131&fields=screen_name,first_name,last_name';

        $ctx = stream_context_create([
            'http' => [
                'method'          => 'GET',
                'timeout'         => 8,
                'follow_location' => 1,
                'header'          => "User-Agent: MRIMWebClient-OpenVKBridge/1.0\r\nAccept: application/json\r\n",
                'ignore_errors'   => true,
            ],
            'ssl' => [
                'verify_peer'      => false,
                'verify_peer_name' => false,
            ],
        ]);

        $rawResponse = @file_get_contents($apiUrl, false, $ctx);
        if ($rawResponse === false) {
            return [
                'success' => false,
                'error'   => 'Failed to connect to OpenVK server at ' . htmlspecialchars($baseUrl),
            ];
        }

        $data = json_decode($rawResponse, true);
        if (!is_array($data)) {
            return [
                'success' => false,
                'error'   => 'Invalid JSON response from OpenVK API',
            ];
        }

        // Check for OpenVK API errors
        if (!empty($data['error'])) {
            $errMsg = $data['error']['error_msg'] ?? 'OpenVK authentication error';
            return [
                'success' => false,
                'error'   => $errMsg,
            ];
        }

        // Check 'response' structure from users.get
        if (!empty($data['response']) && is_array($data['response'])) {
            $user = is_array($data['response'][0] ?? null) ? $data['response'][0] : $data['response'];
            $userId = (int) ($user['id'] ?? $user['uid'] ?? 0);
            $screenName = (string) ($user['screen_name'] ?? ('id' . $userId));
            $firstName = (string) ($user['first_name'] ?? '');
            $lastName = (string) ($user['last_name'] ?? '');

            if ($userId > 0) {
                $displayUser = $screenName ? ('@' . ltrim($screenName, '@')) : ('id' . $userId);
                return [
                    'success'     => true,
                    'user_id'     => $userId,
                    'username'    => $displayUser,
                    'screen_name' => $screenName,
                    'first_name'  => $firstName,
                    'last_name'   => $lastName,
                ];
            }
        }

        // Fallback: try account.getProfileInfo
        $accountApiUrl = $baseUrl . '/method/account.getProfileInfo?access_token=' . urlencode($token) . '&v=5.131';
        $rawAccount = @file_get_contents($accountApiUrl, false, $ctx);
        if ($rawAccount !== false) {
            $accData = json_decode($rawAccount, true);
            if (is_array($accData) && !empty($accData['response']) && is_array($accData['response'])) {
                $profile = $accData['response'];
                $userId = (int) ($profile['id'] ?? 0);
                $screenName = (string) ($profile['screen_name'] ?? ('id' . $userId));
                if ($userId > 0) {
                    return [
                        'success'     => true,
                        'user_id'     => $userId,
                        'username'    => '@' . ltrim($screenName, '@'),
                        'screen_name' => $screenName,
                        'first_name'  => (string) ($profile['first_name'] ?? ''),
                        'last_name'   => (string) ($profile['last_name'] ?? ''),
                    ];
                }
            }
        }

        return [
            'success' => false,
            'error'   => 'Could not resolve user identity from OpenVK token',
        ];
    }

    /**
     * Fetch public user profile info from OpenVK API
     */
    public function fetchUserProfile(int $userId, ?string $baseUrl = null): ?array
    {
        if ($userId <= 0) return null;

        $baseUrl = rtrim($baseUrl ?: $this->defaultOpenVKUrl, '/');
        $cleanBase = preg_replace('~\/(api|method)\/?$~i', '', $baseUrl) ?: 'https://openvk.su';
        $candidates = array_unique([$cleanBase, 'https://openvk.org', 'https://openvk.su']);

        foreach ($candidates as $base) {
            $apiUrl = $base . '/method/users.get?user_ids=' . $userId . '&v=5.131&fields=screen_name,first_name,last_name,photo_50,photo_100,photo_200,photo_400_orig,photo_max,photo_max_orig,has_photo';

            $ctx = stream_context_create([
                'http' => [
                    'method'          => 'GET',
                    'timeout'         => 6,
                    'follow_location' => 1,
                    'header'          => "User-Agent: OpenVK-Client/1.0\r\nAccept: application/json\r\n",
                    'ignore_errors'   => true,
                ],
                'ssl' => [
                    'verify_peer'      => false,
                    'verify_peer_name' => false,
                ],
            ]);

            $rawResponse = @file_get_contents($apiUrl, false, $ctx);
            if ($rawResponse === false) continue;

            $data = json_decode($rawResponse, true);
            if (!is_array($data) || empty($data['response']) || !is_array($data['response'])) continue;

            $u = is_array($data['response'][0] ?? null) ? $data['response'][0] : $data['response'];
            $firstName = (string) ($u['first_name'] ?? '');
            $lastName = (string) ($u['last_name'] ?? '');
            $fullName = trim($firstName . ' ' . $lastName) ?: ('Пользователь #' . $userId);
            $screenName = (string) ($u['screen_name'] ?? ('id' . $userId));
            $photo = (string) ($u['photo_200'] ?? ($u['photo_max'] ?? ($u['photo_400_orig'] ?? ($u['photo_100'] ?? ($u['photo_50'] ?? ($u['photo_max_orig'] ?? ''))))));

            return [
                'id'          => $userId,
                'first_name'  => $firstName,
                'last_name'   => $lastName,
                'full_name'   => $fullName,
                'screen_name' => $screenName,
                'username'    => $screenName ? ('@' . ltrim($screenName, '@')) : ('id' . $userId),
                'avatar'      => $photo,
                'photo_50'    => $u['photo_50'] ?? null,
                'photo_100'   => $u['photo_100'] ?? $photo,
                'photo_200'   => $u['photo_200'] ?? $photo,
            ];
        }

        return null;
    }
}
