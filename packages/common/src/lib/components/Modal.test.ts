import { describe, it, expect, vi } from 'vitest';

// Override the global @testing-library/svelte mock from setup.ts with the real implementation
vi.mock('@testing-library/svelte', async () => await vi.importActual('@testing-library/svelte'));

import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';
import type { Snippet } from 'svelte';
import Modal from './Modal.svelte';

const noopSnippet = (() => null) as unknown as Snippet;

describe('Modal', () => {
	describe('visibility', () => {
		it('renders content when open is true', () => {
			render(Modal, {
				props: {
					open: true,
					title: 'Test Modal',
					children: noopSnippet
				}
			});

			expect(screen.getByRole('dialog')).toBeInTheDocument();
			expect(screen.getByText('Test Modal')).toBeInTheDocument();
		});

		it('does not render when open is false', () => {
			render(Modal, {
				props: {
					open: false,
					title: 'Test Modal',
					children: noopSnippet
				}
			});

			expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
		});
	});

	describe('portal', () => {
		it('renders the dialog into document.body instead of the rendering container', () => {
			const { container } = render(Modal, {
				props: {
					open: true,
					title: 'Test Modal',
					children: noopSnippet
				}
			});

			const dialog = screen.getByRole('dialog');
			expect(dialog.parentElement).toBe(document.body);
			expect(container.contains(dialog)).toBe(false);
		});

		it('moves focus into the dialog when opened', async () => {
			render(Modal, {
				props: {
					open: true,
					title: 'Test Modal',
					children: noopSnippet
				}
			});

			await waitFor(() => expect(screen.getByRole('dialog')).toHaveFocus());
		});

		it('returns focus to the previously focused element when closed', async () => {
			const trigger = document.createElement('button');
			document.body.appendChild(trigger);
			trigger.focus();

			render(Modal, {
				props: {
					open: true,
					title: 'Test Modal',
					children: noopSnippet
				}
			});

			await waitFor(() => expect(screen.getByRole('dialog')).toHaveFocus());
			await fireEvent.click(screen.getByLabelText('Close modal'));

			expect(trigger).toHaveFocus();
		});
	});

	describe('close button', () => {
		it('uses type button so it does not submit a surrounding form', () => {
			render(Modal, {
				props: {
					open: true,
					title: 'Test Modal',
					children: noopSnippet
				}
			});

			expect(screen.getByLabelText('Close modal')).toHaveAttribute('type', 'button');
		});

		it('closes the modal when the X button is clicked', async () => {
			render(Modal, {
				props: {
					open: true,
					title: 'Test Modal',
					children: noopSnippet
				}
			});

			await fireEvent.click(screen.getByLabelText('Close modal'));

			expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
		});
	});

	describe('Escape key', () => {
		it('closes the modal when Escape is pressed from the focused dialog', async () => {
			render(Modal, {
				props: {
					open: true,
					title: 'Test Modal',
					children: noopSnippet
				}
			});

			const dialog = screen.getByRole('dialog');
			await waitFor(() => expect(dialog).toHaveFocus());
			const activeElement = document.activeElement;
			expect(activeElement).toBe(dialog);
			await fireEvent.keyDown(activeElement as Element, { key: 'Escape' });

			expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
		});

		it('does not close when a non-Escape key is pressed', async () => {
			render(Modal, {
				props: {
					open: true,
					title: 'Test Modal',
					children: noopSnippet
				}
			});

			await fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter' });

			expect(screen.getByRole('dialog')).toBeInTheDocument();
		});
	});

	describe('backdrop click', () => {
		it('closes the modal when backdrop is clicked directly', async () => {
			render(Modal, {
				props: {
					open: true,
					title: 'Test Modal',
					children: noopSnippet
				}
			});

			const backdrop = screen.getByRole('dialog');
			await fireEvent.click(backdrop, { target: backdrop, currentTarget: backdrop });

			expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
		});

		it('uses the Tailwind 4 translucent backdrop class', () => {
			render(Modal, {
				props: {
					open: true,
					title: 'Test Modal',
					children: noopSnippet
				}
			});

			const backdrop = screen.getByRole('dialog');
			expect(backdrop.className).toContain('bg-black/50');
			expect(backdrop.className).not.toContain('bg-opacity-50');
		});
	});

	describe('accessibility', () => {
		it('gives each open dialog a unique title id', () => {
			render(Modal, {
				props: { open: true, title: 'First Modal', children: noopSnippet }
			});
			render(Modal, {
				props: { open: true, title: 'Second Modal', children: noopSnippet }
			});

			const ids = screen
				.getAllByRole('dialog')
				.map((dialog) => dialog.getAttribute('aria-labelledby'));

			expect(ids[0]).toBeTruthy();
			expect(ids[1]).toBeTruthy();
			expect(ids[0]).not.toBe(ids[1]);
			expect(document.getElementById(ids[0] as string)).toHaveTextContent('First Modal');
			expect(document.getElementById(ids[1] as string)).toHaveTextContent('Second Modal');
		});
	});

	describe('confirm button', () => {
		it('shows cancel and confirm buttons when onConfirm is provided', () => {
			render(Modal, {
				props: {
					open: true,
					title: 'Test Modal',
					children: noopSnippet,
					onConfirm: vi.fn()
				}
			});

			expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
			expect(screen.getByRole('button', { name: 'Confirm' })).toBeInTheDocument();
		});

		it('does not show confirm/cancel buttons when onConfirm is not provided', () => {
			render(Modal, {
				props: {
					open: true,
					title: 'Test Modal',
					children: noopSnippet
				}
			});

			expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
			expect(screen.queryByRole('button', { name: 'Confirm' })).not.toBeInTheDocument();
		});

		it('calls onConfirm and closes modal when confirm button is clicked', async () => {
			const onConfirm = vi.fn();

			render(Modal, {
				props: {
					open: true,
					title: 'Test Modal',
					children: noopSnippet,
					onConfirm
				}
			});

			await fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));

			expect(onConfirm).toHaveBeenCalledOnce();
			expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
		});

		it('closes modal when cancel button is clicked without calling onConfirm', async () => {
			const onConfirm = vi.fn();

			render(Modal, {
				props: {
					open: true,
					title: 'Test Modal',
					children: noopSnippet,
					onConfirm
				}
			});

			await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

			expect(onConfirm).not.toHaveBeenCalled();
			expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
		});

		it('uses custom confirmText and cancelText', () => {
			render(Modal, {
				props: {
					open: true,
					title: 'Test Modal',
					children: noopSnippet,
					onConfirm: vi.fn(),
					confirmText: 'Delete',
					cancelText: 'Go back'
				}
			});

			expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument();
			expect(screen.getByRole('button', { name: 'Go back' })).toBeInTheDocument();
		});
	});

	describe('size prop', () => {
		it('applies sm size class', () => {
			render(Modal, {
				props: { open: true, title: 'T', children: noopSnippet, size: 'sm' }
			});

			const inner = screen.getByRole('dialog').querySelector('div');
			expect(inner?.className).toContain('max-w-sm');
		});

		it('applies lg size class', () => {
			render(Modal, {
				props: { open: true, title: 'T', children: noopSnippet, size: 'lg' }
			});

			const inner = screen.getByRole('dialog').querySelector('div');
			expect(inner?.className).toContain('max-w-lg');
		});
	});

	describe('confirmVariant prop', () => {
		it('applies danger variant class to confirm button', () => {
			render(Modal, {
				props: {
					open: true,
					title: 'T',
					children: noopSnippet,
					onConfirm: vi.fn(),
					confirmVariant: 'danger'
				}
			});

			const confirmBtn = screen.getByRole('button', { name: 'Confirm' });
			expect(confirmBtn.className).toContain('bg-red-600');
		});

		it('applies primary variant class to confirm button by default', () => {
			render(Modal, {
				props: {
					open: true,
					title: 'T',
					children: noopSnippet,
					onConfirm: vi.fn()
				}
			});

			const confirmBtn = screen.getByRole('button', { name: 'Confirm' });
			expect(confirmBtn.className).toContain('bg-blue-600');
		});
	});
});
