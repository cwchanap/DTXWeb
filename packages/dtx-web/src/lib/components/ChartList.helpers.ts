import type { Pathname } from '$app/types';

export type ChartNavigationItem = {
	id?: number;
	isPublished?: boolean;
	hasUploadedFiles?: boolean;
};

/** A `ChartNavigationItem` whose `id` is a defined number, narrowed by `isPreviewable`. */
export type PreviewableChartItem = ChartNavigationItem & { id: number };

export const isPreviewable = (item: ChartNavigationItem): item is PreviewableChartItem =>
	item.id !== undefined && item.isPublished === true && item.hasUploadedFiles === true;

export const isHttpOrHttpsUrl = (value: string | null | undefined): boolean => {
	if (!value) return false;
	try {
		const protocol = new URL(value).protocol;
		return protocol === 'https:' || protocol === 'http:';
	} catch {
		return false;
	}
};

/**
 * Resolves the primary navigation destination for a chart title.
 *
 * - Blog + previewable (published + uploaded) -> `/preview/[id]`
 * - Owner + uploaded -> `/editor/[id]`
 * - Otherwise -> `null` (no title link)
 */
export const chartTitleHref = (item: ChartNavigationItem, isBlog: boolean): Pathname | null => {
	if (item.id === undefined) return null;
	if (isBlog) return isPreviewable(item) ? `/preview/${item.id}` : null;
	return item.hasUploadedFiles === true ? `/editor/${item.id}` : null;
};

export const changePage = (newPage: number, totalPages: number) => {
	if (newPage < 1 || newPage > totalPages) {
		return null;
	}

	return {
		currentPage: newPage
	};
};

export const handlePageSizeChange = (pageSize: number) => ({
	pageSize,
	currentPage: 1
});
