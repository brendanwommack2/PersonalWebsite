/* =========================================================
   site.js: shared behavior for every page.
   Each block only runs if its page's elements exist,
   so it is safe to load this file everywhere.
   ========================================================= */
(function () {
  'use strict';

  const $  = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  /* -------------------------------------------------------
     1. Footer year (all pages)
     Footers contain: &copy; <span data-year>2026</span> ...
     The number in the HTML is only a fallback if JS is off.
     ------------------------------------------------------- */
  const currentYear = new Date().getFullYear();
  $$('[data-year]').forEach(el => { el.textContent = currentYear; });

  /* -------------------------------------------------------
     2. Dialog helpers (resume modal + image lightbox)
     Handles: focus moves in, focus returns to the trigger,
     Esc closes, Tab stays inside the dialog.
     ------------------------------------------------------- */
  let lastFocused = null;

  function openDialog(dialog, focusEl, display) {
    lastFocused = document.activeElement;
    dialog.style.display = display;
    dialog.setAttribute('aria-hidden', 'false');
    (focusEl || dialog).focus();
  }

  function closeDialog(dialog) {
    dialog.style.display = 'none';
    dialog.setAttribute('aria-hidden', 'true');
    if (lastFocused && typeof lastFocused.focus === 'function') {
      lastFocused.focus();
    }
    lastFocused = null;
  }

  function isOpen(dialog) {
    return dialog.style.display !== '' && dialog.style.display !== 'none';
  }

  function trapTab(dialog, e) {
    if (e.key !== 'Tab') return;
    const focusable = $$('button, [href], iframe, [tabindex]:not([tabindex="-1"])', dialog);
    if (!focusable.length) return;
    const first = focusable[0];
    const last  = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  function wireDialog(dialog, closeBtn) {
    closeBtn.addEventListener('click', () => closeDialog(dialog));
    dialog.addEventListener('click', e => {
      if (e.target === dialog) closeDialog(dialog); // click on the dark backdrop
    });
    document.addEventListener('keydown', e => {
      if (!isOpen(dialog)) return;
      if (e.key === 'Escape') closeDialog(dialog);
      else trapTab(dialog, e);
    });
  }

  /* -------------------------------------------------------
     3. Home: random background photo
     Add or remove filenames here. Case matters on GitHub Pages.
     ------------------------------------------------------- */
  const home = $('.home-page');
  if (home) {
    const backgrounds = [
      'Background1.jpg',
      'Background4.jpg',
      'lake.jpg',
      'TrollWalking.jpeg',
      'DolomiteView.jpeg',
      'DolomiteValley.jpeg',
      'FloweringTree.jpeg'
    ];
    const pick = backgrounds[Math.floor(Math.random() * backgrounds.length)];
    home.style.backgroundImage = `url('images/homeImages/${pick}')`;
  }

  /* -------------------------------------------------------
     4. About: swap the sticky photo as sections scroll past
     Each <section class="about-section" data-img="..."> sets the photo.
     The alt text follows the section heading.
     ------------------------------------------------------- */
  const aboutImage = $('#about-image');
  const aboutSections = $$('.about-section');
  if (aboutImage && aboutSections.length && 'IntersectionObserver' in window) {
    const observer = new IntersectionObserver(entries => {
      entries.forEach(entry => {
        if (!entry.isIntersecting) return;
        const src = entry.target.getAttribute('data-img');
        if (src) aboutImage.src = src;
        const heading = $('h2', entry.target);
        if (heading) aboutImage.alt = 'Photo of Brendan: ' + heading.textContent.trim();
      });
    }, { root: null, rootMargin: '-50px 0px 0px 0px', threshold: 0 });

    aboutSections.forEach(section => observer.observe(section));
  }

  /* -------------------------------------------------------
     5. Contact: resume modal
     ------------------------------------------------------- */
  const resumeModal = $('#resumeModal');
  const openResume  = $('#openResume');
  const closeResume = $('.close-resume');
  if (resumeModal && openResume && closeResume) {
    openResume.addEventListener('click', () => openDialog(resumeModal, closeResume, 'flex'));
    wireDialog(resumeModal, closeResume);
  }

  /* -------------------------------------------------------
     6. Portfolio: image lightbox (mouse and keyboard)
     Every image except the dashboard preview becomes a button:
     it can be tabbed to and opened with Enter or Space.
     ------------------------------------------------------- */
  const lightbox = $('#imageModal');
  const lightboxImg = $('#modalImage');
  const lightboxClose = $('.close-modal');
  if (lightbox && lightboxImg && lightboxClose) {
    const open = img => {
      lightboxImg.src = img.currentSrc || img.src;
      lightboxImg.alt = img.alt || '';
      openDialog(lightbox, lightboxClose, 'block');
    };

    $$('img').forEach(img => {
      if (img.classList.contains('dashboard-preview-img') || img === lightboxImg) return;

      img.tabIndex = 0;
      img.setAttribute('role', 'button');
      img.setAttribute('aria-label', 'View larger: ' + (img.alt || 'image'));

      img.addEventListener('click', () => open(img));
      img.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault(); // stop Space from scrolling the page
          open(img);
        }
      });
    });

    wireDialog(lightbox, lightboxClose);
  }
})();