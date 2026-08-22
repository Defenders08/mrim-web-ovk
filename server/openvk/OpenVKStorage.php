<?php
declare(strict_types=1);

/**
 * OpenVKStorage
 *
 * Dedicated storage engine for mapping client_id -> OpenVK user_id.
 * Stores data in a single JSON file outside the repository directory:
 * /var/lib/mrim-agent/openvk-links.json
 */
class OpenVKStorage
{
    private string $filePath;

    public function __construct(?string $filePath = null)
    {
        $defaultPath = getenv('OPENVK_STORAGE_FILE') ?: (__DIR__ . '/../../openvk-links.json');
        $this->filePath = $filePath ?: $defaultPath;
        $this->ensureStorageReady();
    }

    /**
     * Get path to storage JSON file
     */
    public function getFilePath(): string
    {
        return $this->filePath;
    }

    /**
     * Validate client_id string format (UUID, email, or safe alphanumeric identifier)
     */
    public function isValidClientId(string $clientId): bool
    {
        $trimmed = trim($clientId);
        if ($trimmed === '' || strlen($trimmed) > 128) {
            return false;
        }
        // Standard UUID v4 format: 8-4-4-4-12 hex chars, email or safe alphanumeric string
        return (bool) preg_match('/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i', $trimmed)
            || (bool) preg_match('/^[a-zA-Z0-9_.@+-]{3,128}$/', $trimmed);
    }

    /**
     * Check if directory and JSON file exist, create if missing
     */
    private function ensureStorageReady(): void
    {
        $dir = dirname($this->filePath);
        if (!is_dir($dir)) {
            @mkdir($dir, 0755, true);
        }

        if (!file_exists($this->filePath)) {
            $initialData = "{\n}\n";
            @file_put_contents($this->filePath, $initialData, LOCK_EX);
            @chmod($this->filePath, 0664);
        }
    }

    /**
     * Read and decode links from JSON file
     * Returns associative array: [ client_id => openvk_user_id ]
     */
    public function getAll(): array
    {
        $this->ensureStorageReady();

        if (!file_exists($this->filePath) || !is_readable($this->filePath)) {
            return [];
        }

        $content = @file_get_contents($this->filePath);
        if ($content === false || trim($content) === '') {
            return [];
        }

        $decoded = json_decode($content, true);
        if (!is_array($decoded)) {
            // Corrupted JSON - log warning and return empty array
            error_log("[OpenVKStorage] Warning: Corrupted JSON in {$this->filePath}, resetting in-memory representation");
            return [];
        }

        // Sanitize: ensure keys are strings and values are integers
        $sanitized = [];
        foreach ($decoded as $k => $v) {
            if (is_string($k) && (is_int($v) || (is_string($v) && ctype_digit($v)))) {
                $sanitized[$k] = (int) $v;
            }
        }

        return $sanitized;
    }

    /**
     * Atomically write array of links to JSON file
     */
    private function saveAll(array $data): bool
    {
        $this->ensureStorageReady();

        $json = json_encode($data, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE) . "\n";
        $dir = dirname($this->filePath);
        $tempFile = $dir . '/.openvk_links_' . bin2hex(random_bytes(8)) . '.tmp';

        // Write to temp file with exclusive lock
        $written = @file_put_contents($tempFile, $json, LOCK_EX);
        if ($written === false) {
            // Fallback direct write with LOCK_EX
            return @file_put_contents($this->filePath, $json, LOCK_EX) !== false;
        }

        @chmod($tempFile, 0664);

        // Atomic replace
        if (!@rename($tempFile, $this->filePath)) {
            @unlink($tempFile);
            return @file_put_contents($this->filePath, $json, LOCK_EX) !== false;
        }

        return true;
    }

    /**
     * Get OpenVK user_id linked to client_id
     * Returns integer user_id or null if not linked
     */
    public function get(string $clientId): ?int
    {
        $cleanId = trim($clientId);
        if (!$this->isValidClientId($cleanId)) {
            return null;
        }

        $all = $this->getAll();
        return $all[$cleanId] ?? null;
    }

    /**
     * Check if client_id is linked to OpenVK
     */
    public function has(string $clientId): bool
    {
        return $this->get($clientId) !== null;
    }

    /**
     * Save link: client_id -> OpenVK user_id
     */
    public function set(string $clientId, int $openvkUserId): bool
    {
        $cleanId = trim($clientId);
        if (!$this->isValidClientId($cleanId) || $openvkUserId <= 0) {
            return false;
        }

        $all = $this->getAll();
        $all[$cleanId] = $openvkUserId;

        return $this->saveAll($all);
    }

    /**
     * Remove link for client_id
     */
    public function remove(string $clientId): bool
    {
        $cleanId = trim($clientId);
        if (!$this->isValidClientId($cleanId)) {
            return false;
        }

        $all = $this->getAll();
        if (!array_key_exists($cleanId, $all)) {
            return true; // Already unlinked
        }

        unset($all[$cleanId]);
        return $this->saveAll($all);
    }
}
