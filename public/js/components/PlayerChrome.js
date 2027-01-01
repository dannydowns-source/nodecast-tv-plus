/* Player UI presentation only: do not start, stop or seek media here. */
(function(root) {
    'use strict';
    function bind(overlay) {
        if (!overlay || overlay.dataset.playerChromeBound) return;
        const toggle = overlay.querySelector('[data-player-tools-toggle]');
        const panel = overlay.querySelector('[data-player-tools-panel]');
        if (!toggle || !panel) return;
        overlay.dataset.playerChromeBound = 'true';
        function setExpanded(expanded) {
            if (!expanded && panel.contains(overlay.ownerDocument.activeElement)) {
                toggle.focus({ preventScroll: true });
            }
            panel.hidden = !expanded;
            toggle.setAttribute('aria-expanded', String(expanded));
        }
        setExpanded(false);
        toggle.addEventListener('click', () => setExpanded(panel.hidden));
        overlay.playerChromeCollapse = () => {
            if (panel.hidden) return false;
            setExpanded(false);
            toggle.focus({ preventScroll: true });
            return true;
        };
        // Keep the existing caption, quality and overflow menus within the
        // actual video surface when controls wrap on a narrow screen.
        const menus = Array.from(overlay.querySelectorAll('.watch-captions-menu, .watch-quality-menu, .player-overflow-menu'));
        function positionMenus() {
            const bounds = overlay.getBoundingClientRect();
            if (!bounds.width || !bounds.height) return;
            for (const menu of menus) {
                if (menu.classList.contains('hidden')) continue;
                menu.style.setProperty('--player-menu-width', Math.max(0, bounds.width - 16) + 'px');
                const anchor = menu.parentElement.getBoundingClientRect();
                menu.style.setProperty('--player-menu-height', Math.max(0, anchor.top - bounds.top - 10) + 'px');
                menu.style.setProperty('--player-menu-shift', '0px');
                const rect = menu.getBoundingClientRect();
                const shift = Math.max(bounds.left + 8 - rect.left, Math.min(0, bounds.right - 8 - rect.right));
                menu.style.setProperty('--player-menu-shift', shift + 'px');
            }
        }
        if (typeof MutationObserver !== 'undefined') {
            const observer = new MutationObserver(positionMenus);
            menus.forEach(menu => observer.observe(menu, { attributes: true, attributeFilter: ['class'] }));
        }
        if (typeof ResizeObserver !== 'undefined') new ResizeObserver(positionMenus).observe(overlay);
        if (overlay.dataset.playerChrome === 'live') {
            const container = overlay.parentElement;
            const header = overlay.querySelector('.watch-top-bar');
            const footer = overlay.querySelector('.watch-bottom-bar');
            function measure() {
                const rect = container.getBoundingClientRect();
                if (!rect.height) return;
                const top = Math.max(0, header.getBoundingClientRect().bottom - rect.top + 4);
                const bottom = footer.getBoundingClientRect().top - rect.top - 6;
                container.style.setProperty('--player-info-top', top + 'px');
                const space = Math.max(0, bottom - top);
                container.style.setProperty('--player-info-height', space + 'px');
                container.classList.toggle('player-info-no-space', space < 32);
            }
            if (header && footer && typeof ResizeObserver !== 'undefined') {
                const observer = new ResizeObserver(measure);
                [container, header, footer].forEach(element => observer.observe(element));
                measure();
            }
        }
    }
    function collapseForFocus(focused) {
        return Boolean(focused?.closest?.('[data-player-chrome]')?.playerChromeCollapse?.());
    }
    if (typeof module !== 'undefined') module.exports = { bind, collapseForFocus };
    if (root) root.PlayerChrome = { bind, collapseForFocus };
    if (typeof document !== 'undefined') document.querySelectorAll('[data-player-chrome]').forEach(bind);
})(typeof window !== 'undefined' ? window : null);
