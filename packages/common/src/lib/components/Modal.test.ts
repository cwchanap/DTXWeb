import { describe, it, expect, vi } from 'vitest';

// Override the global @testing-library/svelte mock from setup.ts with the real implementation
vi.mock('@testing-library/svelte', async () => await vi.importActual('@testing-library/svelte'));

import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import type { Snippet } from 'svelte';
import Modal from './Modal.svelte';

const noopSnippet = (() => null) as unknown as Snippet;

const footerSnippet = createRawSnippet(() => ({
	render: () => '<span>FOOTER</span>'
}));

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

		// I5: Tab is contained in the dialog — focus wraps between its first
		// and last focusable control instead of escaping to the editor behind.
		it('keeps Tab focus inside the dialog', async () => {
			const twoButtons = createRawSnippet(() => ({
				render: () =>
					'<div><button type="button">One</button><button type="button">Two</button></div>'
			}));
			render(Modal, {
				props: {
					open: true,
					title: 'Test Modal',
					children: noopSnippet,
					footer: twoButtons
				}
			});

			const dialog = screen.getByRole('dialog');
			const buttons = dialog.querySelectorAll('button');
			expect(buttons.length).toBe(3); // close button + two footer buttons
			const first = buttons[0]!;
			const last = buttons[buttons.length - 1]!;

			last.focus();
			await fireEvent.keyDown(dialog, { key: 'Tab' });
			expect(first).toHaveFocus();

			first.focus();
			await fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
			expect(last).toHaveFocus();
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

	describe('theme prop', () => {
		it('stays light by default', () => {
			render(Modal, { props: { open: true, title: 'T', children: noopSnippet } });

			expect(screen.getByRole('dialog').querySelector('.bg-white')).toBeInTheDocument();
		});

		it('renders the card in the mockup dark colours with theme dark', () => {
			render(Modal, {
				props: { open: true, title: 'T', children: noopSnippet, theme: 'dark' }
			});

			// Mockup `.dg`: #12101f card, #413957 border, radius 10px, shadow 0 14px 40px #000a.
			const card = screen.getByRole('dialog').firstElementChild as HTMLElement;
			expect(card.className).toContain('bg-[#12101f]');
			expect(card.className).toContain('border-[#413957]');
			expect(card.className).toContain('rounded-[10px]');
		});

		it('renders the title in the mockup light colour with theme dark', () => {
			render(Modal, {
				props: {
					open: true,
					title: 'Save changes to EXT?',
					children: noopSnippet,
					theme: 'dark'
				}
			});

			// Mockup `.dg h3`: #f4f2fb.
			expect(screen.getByText('Save changes to EXT?').className).toContain('text-[#f4f2fb]');
		});
	});

	describe('footer snippet', () => {
		it('renders the footer snippet below the content', () => {
			render(Modal, {
				props: {
					open: true,
					title: 'T',
					children: noopSnippet,
					footer: footerSnippet
				}
			});

			expect(screen.getByText('FOOTER')).toBeInTheDocument();
		});

		it('lays the footer out as the mockup dialog footer row', () => {
			render(Modal, {
				props: {
					open: true,
					title: 'T',
					children: noopSnippet,
					footer: footerSnippet
				}
			});

			// Mockup `.df`: flex row, right-aligned, 10px gap, 20px above.
			const row = screen.getByText('FOOTER').parentElement as HTMLElement;
			expect(row.className).toContain('flex');
			expect(row.className).toContain('justify-end');
			expect(row.className).toContain('gap-2.5');
			expect(row.className).toContain('mt-5');
		});

		it('keeps the legacy confirm/cancel buttons when no footer is given', () => {
			render(Modal, {
				props: { open: true, title: 'T', children: noopSnippet, onConfirm: vi.fn() }
			});

			expect(screen.getByRole('button', { name: 'Confirm' })).toBeInTheDocument();
		});

		it('hides the legacy confirm/cancel buttons when a footer is given', () => {
			render(Modal, {
				props: {
					open: true,
					title: 'T',
					children: noopSnippet,
					footer: footerSnippet,
					onConfirm: vi.fn()
				}
			});

			expect(screen.queryByRole('button', { name: 'Confirm' })).not.toBeInTheDocument();
			expect(screen.getByText('FOOTER')).toBeInTheDocument();
		});
	});

	describe('onClose callback', () => {
		it('reports Escape, the close button and a backdrop click through onClose', async () => {
			const onClose = vi.fn();
			const { unmount } = render(Modal, {
				props: { open: true, title: 'T', children: noopSnippet, onClose }
			});

			const dialog = screen.getByRole('dialog');
			await waitFor(() => expect(dialog).toHaveFocus());
			await fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' });
			expect(onClose).toHaveBeenCalledTimes(1);
			unmount();

			render(Modal, { props: { open: true, title: 'T', children: noopSnippet, onClose } });
			await fireEvent.click(screen.getByLabelText('Close modal'));
			expect(onClose).toHaveBeenCalledTimes(2);
			unmount();

			render(Modal, { props: { open: true, title: 'T', children: noopSnippet, onClose } });
			const backdrop = screen.getByRole('dialog');
			await fireEvent.click(backdrop, { target: backdrop, currentTarget: backdrop });
			expect(onClose).toHaveBeenCalledTimes(3);
			unmount();
		});
	});

	describe('dismissible prop', () => {
		it('ignores Escape, the close button and backdrop clicks when false', async () => {
			const onClose = vi.fn();
			render(Modal, {
				props: {
					open: true,
					title: 'T',
					children: noopSnippet,
					onClose,
					dismissible: false
				}
			});

			const dialog = screen.getByRole('dialog');
			await waitFor(() => expect(dialog).toHaveFocus());
			expect(screen.getByLabelText('Close modal')).toBeDisabled();
			await fireEvent.keyDown(dialog, { key: 'Escape' });
			await fireEvent.click(screen.getByLabelText('Close modal'));
			await fireEvent.click(dialog, { target: dialog, currentTarget: dialog });

			expect(screen.getByRole('dialog')).toBeInTheDocument();
			expect(onClose).not.toHaveBeenCalled();
		});

		it('prevents Tab from escaping when every control is disabled', async () => {
			const disabledFooter = createRawSnippet(() => ({
				render: () => '<button type="button" disabled>Save</button>'
			}));
			render(Modal, {
				props: {
					open: true,
					title: 'T',
					children: noopSnippet,
					footer: disabledFooter,
					dismissible: false
				}
			});

			const dialog = screen.getByRole('dialog');
			await waitFor(() => expect(dialog).toHaveFocus());
			expect(dialog.querySelector('button:not([disabled])')).toBeNull();
			const event = new KeyboardEvent('keydown', {
				key: 'Tab',
				bubbles: true,
				cancelable: true
			});

			dialog.dispatchEvent(event);

			expect(event.defaultPrevented).toBe(true);
			expect(dialog).toHaveFocus();
		});

		it('returns focus to the dialog when the focused control becomes disabled', async () => {
			const saveFooter = createRawSnippet(() => ({
				render: () => '<button type="button">Save</button>'
			}));
			render(Modal, {
				props: {
					open: true,
					title: 'T',
					children: noopSnippet,
					footer: saveFooter,
					dismissible: false
				}
			});

			const dialog = screen.getByRole('dialog');
			const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
			save.focus();
			expect(save).toHaveFocus();

			save.disabled = true;

			await waitFor(() => expect(dialog).toHaveFocus());
			const event = new KeyboardEvent('keydown', {
				key: 'Tab',
				bubbles: true,
				cancelable: true
			});
			dialog.dispatchEvent(event);
			expect(event.defaultPrevented).toBe(true);
			expect(dialog).toHaveFocus();
		});
	});

	describe('testId prop', () => {
		it('puts the given data-testid on the dialog', () => {
			render(Modal, {
				props: { open: true, title: 'T', children: noopSnippet, testId: 'save-prompt' }
			});

			expect(screen.getByTestId('save-prompt')).toHaveAttribute('role', 'dialog');
		});
	});
});
