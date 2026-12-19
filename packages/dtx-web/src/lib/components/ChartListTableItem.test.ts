import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';

vi.mock('svelte-i18n');

const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));

vi.mock('@skeletonlabs/skeleton-svelte', async () => {
	const { default: PopoverStub } = await import('../../tests/stubs/PopoverStub.svelte');
	const { default: TooltipStub } = await import('../../tests/stubs/TooltipStub.svelte');
	return { Popover: PopoverStub, Tooltip: TooltipStub };
});

vi.mock('@dtx/common/components', async () => {
	const { default: ModalStub } = await import('../../tests/stubs/ModalStub.svelte');
	const { default: ButtonStub } = await import('../../tests/stubs/ButtonStub.svelte');
	return { Modal: ModalStub, Button: ButtonStub };
});

vi.mock('$lib/toaster', () => ({ default: toastMock }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

import ChartListTableItem from './ChartListTableItem.svelte';
import { goto } from '$app/navigation';

const mockItem = {
	id: 10,
	isPublished: false,
	downloadUrl: null as string | null,
	hasUploadedFiles: true
};

describe('ChartListTableItem', () => {
	const defaultProps = {
		item: mockItem,
		isBlog: false,
		togglePublishChart: vi.fn().mockResolvedValue(undefined),
		onFileDelete: vi.fn()
	};

	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('does not render a dialog in blog mode with no downloadUrl', () => {
		render(ChartListTableItem, { props: { ...defaultProps, isBlog: true } });
		expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
	});

	it('renders the external download link as a new-tab anchor in blog mode', () => {
		render(ChartListTableItem, {
			props: {
				...defaultProps,
				isBlog: true,
				item: { ...mockItem, downloadUrl: 'https://dl.example.com' }
			}
		});
		const externalLink = screen.getByRole('link', {
			name: /chart_list\.external_download_link/i
		});
		expect(externalLink).toHaveAttribute('href', 'https://dl.example.com');
		expect(externalLink).toHaveAttribute('target', '_blank');
		expect(externalLink).toHaveAttribute('rel', 'noopener noreferrer');
	});

	it('renders the not-available state in blog mode when no external URL exists', () => {
		render(ChartListTableItem, {
			props: { ...defaultProps, isBlog: true, item: mockItem }
		});
		expect(
			screen.queryByRole('link', { name: /chart_list\.external_download_link/i })
		).not.toBeInTheDocument();
		expect(screen.getByTitle('chart_list.no_external_link')).toHaveAttribute(
			'aria-disabled',
			'true'
		);
	});

	it('does not render an unsafe external download link in blog mode', () => {
		render(ChartListTableItem, {
			props: {
				...defaultProps,
				isBlog: true,
				item: { ...mockItem, downloadUrl: 'javascript:alert(document.cookie)' }
			}
		});
		expect(
			screen.queryByRole('link', { name: /chart_list\.external_download_link/i })
		).not.toBeInTheDocument();
		expect(screen.getByTitle('chart_list.no_external_link')).toHaveAttribute(
			'aria-disabled',
			'true'
		);
	});

	it('renders a legacy HTTP external download link in blog mode', () => {
		render(ChartListTableItem, {
			props: {
				...defaultProps,
				isBlog: true,
				item: { ...mockItem, downloadUrl: 'http://dl.example.com' }
			}
		});
		expect(
			screen.getByRole('link', { name: /chart_list\.external_download_link/i })
		).toHaveAttribute('href', 'http://dl.example.com');
	});

	it('still renders the external download link when uploaded files are unavailable', () => {
		render(ChartListTableItem, {
			props: {
				...defaultProps,
				isBlog: true,
				item: {
					...mockItem,
					hasUploadedFiles: false,
					downloadUrl: 'https://dl.example.com'
				}
			}
		});
		const externalLink = screen.getByRole('link', {
			name: /chart_list\.external_download_link/i
		});
		expect(externalLink).toHaveAttribute('href', 'https://dl.example.com');
		expect(externalLink).toHaveAttribute('target', '_blank');
		expect(externalLink).toHaveAttribute('rel', 'noopener noreferrer');
	});

	it('renders action buttons in non-blog mode', () => {
		render(ChartListTableItem, { props: defaultProps });
		expect(screen.getByRole('button', { name: 'chart_list.actions' })).toBeInTheDocument();
		expect(screen.getByRole('menuitem', { name: 'Edit details' })).toBeInTheDocument();
	});

	it('shows a compact Preview link in blog mode for a previewable chart', () => {
		render(ChartListTableItem, {
			props: {
				...defaultProps,
				isBlog: true,
				item: { ...mockItem, isPublished: true }
			}
		});

		expect(screen.getByRole('link', { name: 'preview.open' })).toHaveAttribute(
			'href',
			'/preview/10'
		);
	});

	it('shows Preview and Edit details in owner mode for a published uploaded chart', () => {
		render(ChartListTableItem, {
			props: { ...defaultProps, item: { ...mockItem, isPublished: true } }
		});

		// PopoverStub always renders its content.
		expect(screen.getByRole('menuitem', { name: 'preview.open' })).toHaveAttribute(
			'href',
			'/preview/10'
		);
		expect(screen.getByRole('menuitem', { name: 'Edit details' })).toHaveAttribute(
			'href',
			'/app/chart/10'
		);
	});

	describe('Navigation', () => {
		beforeEach(() => {
			vi.mocked(goto).mockClear();
		});

		it('renders "Open in Editor" button in non-blog mode', () => {
			render(ChartListTableItem, { props: defaultProps });
			expect(
				screen.getByRole('button', { name: 'chart_list.open_in_editor' })
			).toBeInTheDocument();
		});

		it('clicking "Open in Editor" navigates to the chart editor', async () => {
			render(ChartListTableItem, { props: defaultProps });
			await fireEvent.click(
				screen.getByRole('button', { name: 'chart_list.open_in_editor' })
			);
			expect(goto).toHaveBeenCalledWith(`/editor/${mockItem.id}`);
		});

		it('renders "Open in Editor" button in blog mode for an uploaded chart', () => {
			render(ChartListTableItem, { props: { ...defaultProps, isBlog: true } });
			expect(
				screen.getByRole('button', { name: 'chart_list.open_in_editor' })
			).toBeInTheDocument();
		});

		it('clicking "Open in Editor" in blog mode navigates to the chart editor', async () => {
			render(ChartListTableItem, { props: { ...defaultProps, isBlog: true } });
			await fireEvent.click(
				screen.getByRole('button', { name: 'chart_list.open_in_editor' })
			);
			expect(goto).toHaveBeenCalledWith(`/editor/${mockItem.id}`);
		});

		it('"Open in Editor" is not rendered in blog mode when hasUploadedFiles is false', () => {
			render(ChartListTableItem, {
				props: {
					...defaultProps,
					isBlog: true,
					item: { ...mockItem, hasUploadedFiles: false }
				}
			});
			expect(
				screen.queryByRole('button', { name: 'chart_list.open_in_editor' })
			).not.toBeInTheDocument();
		});

		it('"Open in Editor" is not rendered when hasUploadedFiles is false', () => {
			render(ChartListTableItem, {
				props: { ...defaultProps, item: { ...mockItem, hasUploadedFiles: false } }
			});
			expect(
				screen.queryByRole('button', { name: 'chart_list.open_in_editor' })
			).not.toBeInTheDocument();
		});

		it('"Open in Editor" is not rendered when hasUploadedFiles is undefined', () => {
			const item = { ...mockItem };
			delete (item as { hasUploadedFiles?: boolean }).hasUploadedFiles;
			render(ChartListTableItem, { props: { ...defaultProps, item } });
			expect(
				screen.queryByRole('button', { name: 'chart_list.open_in_editor' })
			).not.toBeInTheDocument();
		});
	});

	it('clicking Delete opens the confirmation modal', async () => {
		render(ChartListTableItem, { props: defaultProps });

		expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

		await fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

		expect(screen.getByRole('dialog')).toBeInTheDocument();
	});

	it('confirming delete calls onFileDelete', async () => {
		const onFileDelete = vi.fn();
		render(ChartListTableItem, { props: { ...defaultProps, onFileDelete } });

		// Open modal
		await fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

		// Confirm inside dialog
		const dialog = screen.getByRole('dialog');
		const allDeleteButtons = screen.getAllByRole('button', { name: 'Delete' });
		const dialogDeleteButton = allDeleteButtons.find((btn) => dialog.contains(btn));
		await fireEvent.click(dialogDeleteButton!);

		expect(onFileDelete).toHaveBeenCalledWith(mockItem.id);
	});
});
