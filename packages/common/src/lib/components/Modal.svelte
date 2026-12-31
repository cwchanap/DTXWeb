<script lang="ts">
	import type { Snippet } from 'svelte';

	function portal(node: HTMLElement) {
		if (typeof document === 'undefined') {
			return;
		}

		const previouslyFocused =
			document.activeElement instanceof HTMLElement ? document.activeElement : null;
		document.body.appendChild(node);
		node.focus();

		// A focused control that becomes disabled or is replaced drops focus to
		// body in Chromium, outside this dialog's keydown trap. Unless another
		// focusable control inside the modal has focus, take it back.
		const observer = new MutationObserver(() => {
			const active = document.activeElement;
			if (
				!(active instanceof HTMLElement) ||
				!node.contains(active) ||
				!active.matches(FOCUSABLE_SELECTOR)
			) {
				node.focus();
			}
		});
		observer.observe(node, {
			childList: true,
			subtree: true,
			attributes: true,
			attributeFilter: ['disabled', 'tabindex', 'href']
		});

		return () => {
			observer.disconnect();
			node.remove();
			if (previouslyFocused?.isConnected) {
				previouslyFocused.focus();
			}
		};
	}

	type ModalSize = 'sm' | 'md' | 'lg';
	type ConfirmVariant = 'primary' | 'danger';
	type ModalTheme = 'light' | 'dark';

	interface Props {
		open?: boolean;
		title: string;
		children?: Snippet;
		onConfirm?: () => void;
		confirmText?: string;
		cancelText?: string;
		confirmVariant?: ConfirmVariant;
		size?: ModalSize;
		/** 'dark' matches the desktop editor dialog mockup; default stays light. */
		theme?: ModalTheme;
		/** Optional footer row (right-aligned flex); replaces the confirm/cancel buttons. */
		footer?: Snippet;
		/** Reports every close path (Escape, close button, backdrop) to the owner. */
		onClose?: () => void;
		/** When false, Escape, the close button and backdrop leave the dialog open. */
		dismissible?: boolean;
		/** data-testid for the dialog element. */
		testId?: string;
	}

	let dialogElement: HTMLElement | undefined = $state();

	const FOCUSABLE_SELECTOR =
		'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

	let {
		open = $bindable(false),
		title,
		children,
		onConfirm,
		confirmText = 'Confirm',
		cancelText = 'Cancel',
		confirmVariant = 'primary',
		size = 'md',
		theme = 'light',
		footer,
		onClose,
		dismissible = true,
		testId
	}: Props = $props();

	const titleId = $props.id();

	function closeModal() {
		if (!dismissible) return;
		open = false;
		onClose?.();
	}

	function handleBackdropClick(event: MouseEvent) {
		if (event.target === event.currentTarget) {
			closeModal();
		}
	}

	function handleKeydown(event: KeyboardEvent) {
		if (event.key === 'Escape') {
			closeModal();
			return;
		}
		// Tab is contained in the dialog: focus wraps between its first and
		// last focusable control instead of escaping to the editor behind.
		if (event.key === 'Tab' && dialogElement) {
			const focusables = dialogElement.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
			if (focusables.length === 0) {
				event.preventDefault();
				dialogElement.focus();
				return;
			}
			const first = focusables[0]!;
			const last = focusables[focusables.length - 1]!;
			const active = document.activeElement;
			if (event.shiftKey && (active === first || active === dialogElement)) {
				event.preventDefault();
				last.focus();
			} else if (!event.shiftKey && active === last) {
				event.preventDefault();
				first.focus();
			}
		}
	}

	function handleConfirm() {
		onConfirm?.();
		closeModal();
	}

	const sizeClasses: Record<ModalSize, string> = {
		sm: 'max-w-sm',
		md: 'max-w-md',
		lg: 'max-w-lg'
	} as const;

	const confirmClasses: Record<ConfirmVariant, string> = {
		primary:
			'rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2',
		danger: 'rounded-md bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700 focus:outline-none focus:ring-2 focus:ring-red-500 focus:ring-offset-2'
	} as const;

	// Card: mockup `.dg` values for dark — #12101f card, #413957 border, radius
	// 10px, padding 22px, shadow 0 14px 40px rgba(0,0,0,0.63).
	const cardClasses: Record<ModalTheme, string> = {
		light: 'bg-white rounded-lg p-6',
		dark: 'border-[#413957] bg-[#12101f] rounded-[10px] border p-[22px] shadow-[0_14px_40px_rgba(0,0,0,0.63)]'
	} as const;
	const titleClasses: Record<ModalTheme, string> = {
		light: 'text-gray-900',
		dark: 'text-[#f4f2fb]'
	} as const;
	const closeButtonClasses: Record<ModalTheme, string> = {
		light: 'text-gray-400 hover:bg-gray-100 hover:text-gray-600',
		dark: 'text-[#c9c5de] hover:bg-[#221e3a] hover:text-[#f4f2fb]'
	} as const;
</script>

{#if open}
	<div
		{@attach portal}
		bind:this={dialogElement}
		class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm"
		onclick={handleBackdropClick}
		onkeydown={handleKeydown}
		role="dialog"
		aria-modal="true"
		aria-labelledby={titleId}
		tabindex="-1"
		data-testid={testId}
	>
		<div class="relative mx-4 w-full shadow-xl {cardClasses[theme]} {sizeClasses[size]}">
			<div class="mb-4 flex items-center justify-between">
				<h3 id={titleId} class="text-lg font-semibold {titleClasses[theme]}">{title}</h3>
				<button
					type="button"
					onclick={closeModal}
					disabled={!dismissible}
					class="rounded-full p-1 {closeButtonClasses[theme]}"
					aria-label="Close modal"
				>
					<svg class="h-5 w-5" viewBox="0 0 20 20" fill="currentColor">
						<path
							fill-rule="evenodd"
							d="M4.293 4.293a1 1 0 011.414 0L10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 010-1.414z"
							clip-rule="evenodd"
						/>
					</svg>
				</button>
			</div>

			<div class={footer ? '' : 'mb-6'}>
				{#if children}{@render children()}{/if}
			</div>

			{#if footer}
				<!-- Mockup `.df`: right-aligned row, 10px gap, 20px above. -->
				<div class="mt-5 flex justify-end gap-2.5">
					{@render footer()}
				</div>
			{:else if onConfirm}
				<div class="flex justify-end gap-3">
					<button
						type="button"
						onclick={closeModal}
						class="rounded-md border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 focus:outline-none"
					>
						{cancelText}
					</button>
					<button
						type="button"
						onclick={handleConfirm}
						class={confirmClasses[confirmVariant]}
					>
						{confirmText}
					</button>
				</div>
			{/if}
		</div>
	</div>
{/if}
