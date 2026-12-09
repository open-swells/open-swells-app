import { Show, onCleanup, onMount } from 'solid-js';
import { appStore } from '../store/appStore';

export function SignInModal() {
  onMount(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && appStore.signInModalOpen()) {
        appStore.setSignInModalOpen(false);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    onCleanup(() => document.removeEventListener('keydown', onKeyDown));
  });

  return (
    <Show when={appStore.signInModalOpen()}>
      <div
        id="signInModal"
        class="fixed z-50 inset-0 bg-black/70 backdrop-blur-[2px] flex items-start justify-center pt-[20vh] px-4"
        role="dialog"
        aria-modal="true"
        aria-labelledby="signInTitle"
        onClick={(e) => {
          if (e.target === e.currentTarget) appStore.setSignInModalOpen(false);
        }}
      >
        <div class="surface surface-float w-full max-w-[320px] overflow-hidden">
          <div class="h-11 px-4 border-b border-[#2f3137] flex items-center justify-between">
            <h2 id="signInTitle" class="text-sm font-semibold text-white">
              Sync across devices
            </h2>
            <button
              type="button"
              class="icon-button close-button"
              onClick={() => appStore.setSignInModalOpen(false)}
              aria-label="Close"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="m18 6-12 12M6 6l12 12" />
              </svg>
            </button>
          </div>
          <div class="p-4">
            <button
              type="button"
              onClick={() => appStore.signIn()}
              class="toolbar-button w-full justify-center !h-9"
            >
              <img
                src="https://www.gstatic.com/firebasejs/ui/2.0.0/images/auth/google.svg"
                alt="Google"
                style={{ width: '16px', height: '16px' }}
              />
              Continue with Google
            </button>
            <p class="mt-3 text-[11px] leading-relaxed text-[#a6aab2]">
              Your favorites already save on this device. Sign in to keep them in sync on your phone and computer.
            </p>
          </div>
        </div>
      </div>
    </Show>
  );
}
