import { describe, it, expect, vi } from 'vitest';

// Override the global @testing-library/svelte mock from setup.ts with the real implementation
vi.mock('@testing-library/svelte', async () => await vi.importActual('@testing-library/svelte'));

import { render, screen } from '@testing-library/svelte';
import { createRawSnippet, type ComponentProps } from 'svelte';
import Button from './Button.svelte';

type ButtonProps = ComponentProps<typeof Button>;
type Variant = NonNullable<ButtonProps['variant']>;
type Size = NonNullable<ButtonProps['size']>;

const children = createRawSnippet(() => ({
	render: () => '<span>Click me</span>'
}));

const iconRight = createRawSnippet(() => ({
	render: () => '<svg data-testid="icon-right"></svg>'
}));

const renderButton = (props: Partial<ButtonProps> = {}) =>
	render(Button, {
		props: {
			children,
			...props
		}
	});

const getButton = () => screen.getByRole('button', { name: 'Click me' });

describe('Button', () => {
	const variantCases: Array<[Variant, string[]]> = [
		['default', ['bg-gray-200', 'text-gray-900', 'hover:bg-gray-300']],
		['primary', ['bg-blue-600', 'text-white', 'hover:bg-blue-700', 'focus:ring-blue-500']],
		['secondary', ['bg-gray-800', 'text-white', 'hover:bg-gray-900', 'focus:ring-gray-600']],
		['outline', ['border', 'border-gray-300', 'hover:bg-gray-50']],
		['ghost', ['hover:bg-gray-100']],
		['danger', ['bg-red-600', 'text-white', 'hover:bg-red-700', 'focus:ring-red-500']],
		[
			'menuItem',
			['hover:bg-gray-100', 'text-gray-700', 'text-sm', 'rounded-none', 'px-4', 'py-2']
		],
		['floating', ['bg-white', 'shadow-lg', 'hover:shadow-xl', 'rounded-full']]
	];

	it.each(variantCases)('applies the %s variant classes', (variant, expectedClasses) => {
		renderButton({ variant });

		for (const expectedClass of expectedClasses) {
			expect(getButton()).toHaveClass(expectedClass);
		}
	});

	const sizeCases: Array<[Size, string[]]> = [
		['sm', ['h-8', 'px-2', 'text-sm']],
		['md', ['h-10', 'px-4']],
		['lg', ['h-12', 'px-6']],
		['icon', ['h-9', 'w-9']]
	];

	it.each(sizeCases)('applies the %s size classes', (size, expectedClasses) => {
		renderButton({ size });

		for (const expectedClass of expectedClasses) {
			expect(getButton()).toHaveClass(expectedClass);
		}
	});

	it('applies fullWidth', () => {
		renderButton({ fullWidth: true });

		expect(getButton()).toHaveClass('w-full');
	});

	it('applies explicit padding', () => {
		renderButton({ padding: '4' });

		expect(getButton()).toHaveClass('p-4');
	});

	it('applies position and centered placement', () => {
		renderButton({ position: 'absolute', centered: true });

		const button = getButton();
		expect(button).toHaveClass('absolute');
		expect(button).toHaveClass('top-1/2');
		expect(button).toHaveClass('left-1/2');
		expect(button).toHaveClass('-translate-x-1/2');
		expect(button).toHaveClass('-translate-y-1/2');
		expect(button).toHaveClass('transform');
	});

	it('disables the native button', () => {
		renderButton({ disabled: true });

		expect(getButton()).toBeDisabled();
	});

	it('appends custom classes', () => {
		renderButton({ class: 'custom-class' });

		expect(getButton()).toHaveClass('custom-class');
	});

	it('renders iconRight after the content with spacing', () => {
		renderButton({ iconRight });

		const icon = screen.getByTestId('icon-right');
		expect(icon.parentElement).toHaveClass('ml-2');
		expect(getButton().lastElementChild).toBe(icon.parentElement);
	});
});
