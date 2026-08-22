/**
 * Mail.Ru Agent / OpenVK Web Client — Notification System (notification.js)
 * 
 * Provides the global NewNotification(...) function for displaying
 * visual desktop-style and in-app popup notifications (Будильник / WakeUp, messages, etc.)
 */

(function () {
    'use strict';

    // Inject CSS styles for notifications once
    function injectNotificationStyles() {
        if (document.getElementById('mrim-notification-styles')) return;

        const style = document.createElement('style');
        style.id = 'mrim-notification-styles';
        style.textContent = `
            #mrim-notifications-container {
                position: fixed;
                bottom: 20px;
                right: 20px;
                z-index: 999999;
                display: flex;
                flex-direction: column-reverse;
                gap: 10px;
                pointer-events: none;
                max-width: calc(100vw - 32px);
                width: 340px;
                font-family: Tahoma, Verdana, Arial, sans-serif;
            }

            @media (max-width: 600px) {
                #mrim-notifications-container {
                    top: 16px;
                    bottom: auto;
                    left: 16px;
                    right: 16px;
                    width: auto;
                    max-width: 100%;
                    flex-direction: column;
                }
            }

            .mrim-notification-card {
                pointer-events: auto;
                background: #ffffff;
                border: 1px solid #4a6f94;
                box-shadow: 0 4px 16px rgba(0, 0, 0, 0.28), 0 0 0 1px rgba(74, 111, 148, 0.2);
                border-radius: 0 !important;
                display: flex;
                flex-direction: column;
                overflow: hidden;
                cursor: pointer;
                user-select: none;
                transition: transform 0.2s ease, opacity 0.25s ease, box-shadow 0.2s ease;
                animation: mrim-toast-slide-in 0.35s cubic-bezier(0.16, 1, 0.3, 1) forwards;
                position: relative;
            }

            .mrim-notification-card:hover {
                box-shadow: 0 6px 20px rgba(0, 0, 0, 0.35), 0 0 0 1px rgba(74, 111, 148, 0.4);
                transform: translateY(-2px);
            }

            .mrim-notification-card.closing {
                animation: mrim-toast-slide-out 0.25s ease forwards;
            }

            .mrim-notification-card.alarm-shake {
                animation: mrim-toast-slide-in 0.35s cubic-bezier(0.16, 1, 0.3, 1) forwards, mrim-alarm-pulse 0.6s ease-in-out 3;
            }

            /* Header Bar */
            .mrim-toast-header {
                background: #597da3;
                color: #ffffff;
                padding: 5px 8px 5px 10px;
                display: flex;
                align-items: center;
                justify-content: space-between;
                font-size: 11px;
                font-weight: bold;
                line-height: 1.2;
                border-bottom: 1px solid #446383;
            }

            .mrim-toast-badge {
                display: flex;
                align-items: center;
                gap: 5px;
                color: #ffffff;
                font-size: 11px;
            }

            .mrim-toast-badge-icon {
                font-size: 12px;
                display: inline-block;
                animation: mrim-bell-wiggle 1s ease-in-out infinite;
            }

            .mrim-toast-close-btn {
                background: transparent;
                border: none;
                color: #ffffff;
                font-size: 14px;
                font-weight: bold;
                line-height: 1;
                cursor: pointer;
                padding: 2px 4px;
                opacity: 0.8;
                transition: opacity 0.15s ease, transform 0.15s ease;
                border-radius: 0 !important;
            }

            .mrim-toast-close-btn:hover {
                opacity: 1;
                transform: scale(1.15);
            }

            /* Body */
            .mrim-toast-body {
                padding: 10px 12px;
                display: flex;
                align-items: center;
                gap: 12px;
                background: #ffffff;
            }

            .mrim-toast-avatar-wrap {
                width: 44px;
                height: 44px;
                min-width: 44px;
                min-height: 44px;
                background: #eef2f6;
                border: 1px solid #c0ccd8;
                position: relative;
                display: flex;
                align-items: center;
                justify-content: center;
                overflow: hidden;
            }

            .mrim-toast-avatar-img {
                width: 100%;
                height: 100%;
                object-fit: cover;
                display: block;
            }

            .mrim-toast-avatar-fallback {
                font-size: 22px;
                line-height: 1;
                display: flex;
                align-items: center;
                justify-content: center;
            }

            .mrim-toast-content {
                flex: 1;
                min-width: 0;
                display: flex;
                flex-direction: column;
                gap: 3px;
            }

            .mrim-toast-title {
                font-size: 12px;
                font-weight: bold;
                color: #2b3a4a;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }

            .mrim-toast-message {
                font-size: 11px;
                color: #4b6375;
                line-height: 1.35;
                word-break: break-word;
            }

            .mrim-toast-action-hint {
                font-size: 10px;
                color: #0055a5;
                font-weight: 500;
                margin-top: 2px;
            }

            /* Progress Timer Bar */
            .mrim-toast-progress-bar {
                height: 3px;
                background: #e0e8f0;
                width: 100%;
                position: relative;
                overflow: hidden;
            }

            .mrim-toast-progress-fill {
                height: 100%;
                background: #597da3;
                width: 100%;
                transform-origin: left;
                transition: width linear;
            }

            /* Keyframe Animations */
            @keyframes mrim-toast-slide-in {
                from {
                    opacity: 0;
                    transform: translateY(20px) scale(0.96);
                }
                to {
                    opacity: 1;
                    transform: translateY(0) scale(1);
                }
            }

            @keyframes mrim-toast-slide-out {
                from {
                    opacity: 1;
                    transform: translateY(0) scale(1);
                }
                to {
                    opacity: 0;
                    transform: translateY(20px) scale(0.96);
                }
            }

            @keyframes mrim-alarm-pulse {
                0% {
                    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.28), 0 0 0 1px rgba(74, 111, 148, 0.2);
                }
                50% {
                    box-shadow: 0 4px 22px rgba(255, 68, 68, 0.65), 0 0 0 2px rgba(255, 68, 68, 0.7);
                    transform: translateY(-2px) scale(1.02);
                }
                100% {
                    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.28), 0 0 0 1px rgba(74, 111, 148, 0.2);
                }
            }

            @keyframes mrim-bell-wiggle {
                0%, 100% { transform: rotate(0deg); }
                20% { transform: rotate(-18deg); }
                40% { transform: rotate(18deg); }
                60% { transform: rotate(-10deg); }
                80% { transform: rotate(10deg); }
            }
        `;
        document.head.appendChild(style);
    }

    /**
     * Get or create container for notifications
     */
    function getNotificationContainer() {
        let container = document.getElementById('mrim-notifications-container');
        if (!container) {
            container = document.createElement('div');
            container.id = 'mrim-notifications-container';
            container.setAttribute('aria-live', 'polite');
            document.body.appendChild(container);
        }
        return container;
    }

    /**
     * Helper to safely escape text for HTML insertion
     */
    function escapeHtml(str) {
        if (str === null || str === undefined) return '';
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    /**
     * Display a new notification
     *
     * @param {string} title - Contact name or notification title (e.g. "Алексей Смирнов")
     * @param {string} message - Notification text (e.g. "Вам отправили БУДИЛЬНИК!")
     * @param {string} avatarUrl - URL of the contact's avatar
     * @param {Function} [onClick] - Optional callback function triggered when clicked
     * @param {number} [duration=6000] - Duration in milliseconds before auto-dismiss (default: 6000ms)
     * @returns {HTMLElement} The created notification element
     */
    function NewNotification(title, message, avatarUrl, onClick, duration = 6000) {
        injectNotificationStyles();

        const container = getNotificationContainer();
        const safeTitle = escapeHtml(title || 'Mail.Ru Агент');
        const safeMessage = escapeHtml(message || 'Вам отправили БУДИЛЬНИК!');
        const isAlarm = safeMessage.toLowerCase().includes('будильник') || (title && title.toLowerCase().includes('будильник'));

        // Notification Card Element
        const card = document.createElement('div');
        card.className = 'mrim-notification-card' + (isAlarm ? ' alarm-shake' : '');
        card.setAttribute('role', 'alert');

        // Fallback default avatar SVG (Dog / User silhouette)
        const defaultAvatarDataUri = 'data:image/svg+xml;utf8,' + encodeURIComponent(`
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100">
                <rect width="100" height="100" fill="#adb8c5"/>
                <path d="M 28 32 L 35 18 L 44 26 L 56 26 L 65 18 L 72 32 C 78 44 78 58 72 68 C 66 78 56 82 50 82 C 44 82 34 78 28 68 C 22 58 22 44 28 32 Z" fill="#ebf0f5"/>
                <path d="M 37 42 L 43 48 M 43 42 L 37 48" stroke="#adb8c5" stroke-width="3.5" stroke-linecap="round"/>
                <path d="M 57 42 L 63 48 M 63 42 L 57 48" stroke="#adb8c5" stroke-width="3.5" stroke-linecap="round"/>
                <ellipse cx="50" cy="59" rx="4.5" ry="3.5" fill="#adb8c5"/>
                <path d="M 50 62.5 L 50 66" stroke="#adb8c5" stroke-width="2.5" stroke-linecap="round"/>
            </svg>
        `);

        const avatarSrc = avatarUrl ? escapeHtml(avatarUrl) : defaultAvatarDataUri;

        card.innerHTML = `
            <div class="mrim-toast-header">
                <div class="mrim-toast-badge">
                    <span class="mrim-toast-badge-icon">${isAlarm ? '🔔' : '💬'}</span>
                    <span>${isAlarm ? 'Будильник • Mail.Ru Агент' : 'Новое сообщение'}</span>
                </div>
                <button type="button" class="mrim-toast-close-btn" title="Закрыть уведомление">&times;</button>
            </div>
            <div class="mrim-toast-body">
                <div class="mrim-toast-avatar-wrap">
                    <img class="mrim-toast-avatar-img" src="${avatarSrc}" alt="${safeTitle}" />
                </div>
                <div class="mrim-toast-content">
                    <div class="mrim-toast-title" title="${safeTitle}">${safeTitle}</div>
                    <div class="mrim-toast-message">${safeMessage}</div>
                    <div class="mrim-toast-action-hint">Нажмите, чтобы открыть диалог →</div>
                </div>
            </div>
            <div class="mrim-toast-progress-bar">
                <div class="mrim-toast-progress-fill"></div>
            </div>
        `;

        // Handle image load error fallback
        const img = card.querySelector('.mrim-toast-avatar-img');
        if (img) {
            img.onerror = function () {
                this.onerror = null;
                this.src = defaultAvatarDataUri;
            };
        }

        // Timer and Dismissal Logic
        let remainingTime = Math.max(1000, Number(duration) || 6000);
        let startTime = Date.now();
        let timerId = null;
        let isClosed = false;

        const progressFill = card.querySelector('.mrim-toast-progress-fill');
        if (progressFill) {
            progressFill.style.transition = `width ${remainingTime}ms linear`;
            // Trigger transition on next frame
            requestAnimationFrame(() => {
                progressFill.style.width = '0%';
            });
        }

        function closeToast() {
            if (isClosed) return;
            isClosed = true;
            if (timerId) clearTimeout(timerId);

            card.classList.add('closing');
            setTimeout(() => {
                if (card.parentNode) {
                    card.parentNode.removeChild(card);
                }
            }, 250);
        }

        function startTimer(ms) {
            if (timerId) clearTimeout(timerId);
            startTime = Date.now();
            timerId = setTimeout(closeToast, ms);
        }

        // Close button click handler
        const closeBtn = card.querySelector('.mrim-toast-close-btn');
        if (closeBtn) {
            closeBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                closeToast();
            });
        }

        // Main card click handler
        card.addEventListener('click', (e) => {
            // Prevent if click was on close button
            if (e.target.closest('.mrim-toast-close-btn')) return;

            closeToast();

            if (typeof onClick === 'function') {
                try {
                    onClick();
                } catch (err) {
                    console.error('Error executing notification onClick handler:', err);
                }
            }
        });

        // Pause timer on hover
        card.addEventListener('mouseenter', () => {
            if (isClosed) return;
            if (timerId) clearTimeout(timerId);
            const elapsed = Date.now() - startTime;
            remainingTime = Math.max(500, remainingTime - elapsed);

            if (progressFill) {
                const currentWidth = progressFill.getBoundingClientRect().width;
                const totalWidth = progressFill.parentElement.getBoundingClientRect().width || 1;
                const pct = Math.max(0, (currentWidth / totalWidth) * 100);
                progressFill.style.transition = 'none';
                progressFill.style.width = pct + '%';
            }
        });

        card.addEventListener('mouseleave', () => {
            if (isClosed) return;
            if (progressFill) {
                progressFill.style.transition = `width ${remainingTime}ms linear`;
                requestAnimationFrame(() => {
                    progressFill.style.width = '0%';
                });
            }
            startTimer(remainingTime);
        });

        // Add to container and start initial timer
        container.appendChild(card);
        startTimer(remainingTime);

        return card;
    }

    // Export globally to window
    window.NewNotification = NewNotification;

})();
