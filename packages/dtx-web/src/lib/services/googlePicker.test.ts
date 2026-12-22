import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const options = { accessToken: 'token-1', apiKey: 'key-1', appId: '1234' };

const scripts = (): HTMLScriptElement[] =>
	Array.from(document.querySelectorAll('script[src="https://apis.google.com/js/api.js"]'));

/** Stands in for the two globals that api.js defines once it has loaded. */
const installGoogle = () => {
	let emit: (data: Record<string, unknown>) => void = () => {};
	const view = {
		setIncludeFolders: vi.fn().mockReturnThis(),
		setSelectFolderEnabled: vi.fn().mockReturnThis(),
		setMimeTypes: vi.fn().mockReturnThis()
	};
	const picker = { setVisible: vi.fn(), dispose: vi.fn() };
	const builder = {
		addView: vi.fn().mockReturnThis(),
		setOAuthToken: vi.fn().mockReturnThis(),
		setDeveloperKey: vi.fn().mockReturnThis(),
		setAppId: vi.fn().mockReturnThis(),
		setCallback: vi.fn((callback: typeof emit) => {
			emit = callback;
			return builder;
		}),
		build: vi.fn(() => picker)
	};
	Object.assign(window, {
		gapi: { load: (_name: string, callback: () => void) => callback() },
		google: {
			picker: {
				PickerBuilder: vi.fn(function () {
					return builder;
				}),
				DocsView: vi.fn(function () {
					return view;
				}),
				ViewId: { FOLDERS: 'folders' },
				Action: { PICKED: 'picked', CANCEL: 'cancel', ERROR: 'error' },
				Response: { ACTION: 'action', DOCUMENTS: 'docs' },
				Document: { ID: 'id' }
			}
		}
	});
	return { view, picker, builder, emit: (data: Record<string, unknown>) => emit(data) };
};

describe('pickDriveFolder', () => {
	beforeEach(() => {
		vi.resetModules();
		document.head.innerHTML = '';
	});

	afterEach(() => {
		Reflect.deleteProperty(window, 'gapi');
		Reflect.deleteProperty(window, 'google');
	});

	it('loads Picker only when used, resolves the picked folder and disposes it', async () => {
		const { pickDriveFolder } = await import('./googlePicker');
		expect(scripts()).toHaveLength(0);

		const picked = pickDriveFolder(options);
		const google = installGoogle();
		scripts()[0].dispatchEvent(new Event('load'));
		await vi.waitFor(() => expect(google.picker.setVisible).toHaveBeenCalledWith(true));

		expect(google.view.setSelectFolderEnabled).toHaveBeenCalledWith(true);
		expect(google.view.setMimeTypes).toHaveBeenCalledWith('application/vnd.google-apps.folder');
		expect(google.builder.setOAuthToken).toHaveBeenCalledWith('token-1');
		expect(google.builder.setDeveloperKey).toHaveBeenCalledWith('key-1');
		expect(google.builder.setAppId).toHaveBeenCalledWith('1234');
		// Picker also reports that it has loaded; that is not a result.
		google.emit({ action: 'loaded' });
		expect(google.picker.dispose).not.toHaveBeenCalled();

		google.emit({ action: 'picked', docs: [{ id: 'folder-1' }] });
		await expect(picked).resolves.toBe('folder-1');
		expect(google.picker.dispose).toHaveBeenCalledOnce();
	});

	it.each([
		['cancel', null],
		['error', 'Google Picker reported an error']
	])('disposes the picker after %s', async (action, failure) => {
		const { pickDriveFolder } = await import('./googlePicker');
		const picked = pickDriveFolder(options);
		const google = installGoogle();
		scripts()[0].dispatchEvent(new Event('load'));
		await vi.waitFor(() => expect(google.picker.setVisible).toHaveBeenCalled());

		google.emit({ action });

		if (failure) await expect(picked).rejects.toThrow(failure);
		else await expect(picked).resolves.toBeNull();
		expect(google.picker.dispose).toHaveBeenCalledOnce();
	});

	it('retries the script after it failed to load', async () => {
		const { pickDriveFolder } = await import('./googlePicker');
		const first = pickDriveFolder(options);
		const [failed] = scripts();
		failed.dispatchEvent(new Event('error'));
		await expect(first).rejects.toThrow('Google Picker failed to load');

		void pickDriveFolder(options);

		expect(scripts()).toHaveLength(1);
		expect(scripts()[0]).not.toBe(failed);
	});
});
