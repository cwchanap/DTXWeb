import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

const options = { accessToken: 'token-1', apiKey: 'key-1', appId: '1234' };

const scripts = (): HTMLScriptElement[] =>
	Array.from(document.querySelectorAll('script[src="https://apis.google.com/js/api.js"]'));

/** The config form of gapi.load that the module passes in. */
type LoadConfig = { callback: () => void; onerror: () => void; ontimeout: () => void };

/**
 * Stands in for the two globals that api.js defines once it has loaded.
 * `loadPicker` decides how the module load settles; by default it succeeds.
 */
const installGoogle = (
	loadPicker: (config: LoadConfig) => void = (config) => config.callback()
) => {
	let emit: (data: Record<string, unknown>) => void = () => {};
	const view = {
		setIncludeFolders: vi.fn().mockReturnThis(),
		setSelectFolderEnabled: vi.fn().mockReturnThis(),
		setMimeTypes: vi.fn().mockReturnThis(),
		setFileIds: vi.fn().mockReturnThis()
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
		gapi: { load: (_name: string, config: LoadConfig) => loadPicker(config) },
		google: {
			picker: {
				PickerBuilder: vi.fn(function () {
					return builder;
				}),
				DocsView: vi.fn(function () {
					return view;
				}),
				ViewId: { FOLDERS: 'folders', DOCS: 'docs' },
				Action: { PICKED: 'picked', CANCEL: 'cancel', ERROR: 'error' },
				Response: { ACTION: 'action', DOCUMENTS: 'docs' },
				Document: { ID: 'id' }
			}
		}
	});
	const docsView = (window as unknown as { google: { picker: { DocsView: Mock } } }).google.picker
		.DocsView;
	return {
		view,
		docsView,
		picker,
		builder,
		emit: (data: Record<string, unknown>) => emit(data)
	};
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

	it('rejects a pick that returns no folder and disposes the picker', async () => {
		const { pickDriveFolder } = await import('./googlePicker');
		const picked = pickDriveFolder(options);
		const google = installGoogle();
		scripts()[0].dispatchEvent(new Event('load'));
		await vi.waitFor(() => expect(google.picker.setVisible).toHaveBeenCalled());

		google.emit({ action: 'picked', docs: [] });

		await expect(picked).rejects.toThrow('Google Picker did not return an ID');
		expect(google.picker.dispose).toHaveBeenCalledOnce();
	});

	it.each([
		['reports an error', (config: LoadConfig) => config.onerror()],
		['times out', (config: LoadConfig) => config.ontimeout()],
		[
			'loads without the Picker namespace',
			(config: LoadConfig) => {
				Reflect.deleteProperty(window, 'google');
				config.callback();
			}
		]
	])('rejects when the module %s, then loads again on retry', async (_label, loadPicker) => {
		const { pickDriveFolder } = await import('./googlePicker');
		const first = pickDriveFolder(options);
		installGoogle(loadPicker);
		scripts()[0].dispatchEvent(new Event('load'));
		await expect(first).rejects.toThrow('Google Picker failed to load');
		expect(scripts()).toHaveLength(0);

		const second = pickDriveFolder(options);
		const google = installGoogle();
		expect(scripts()).toHaveLength(1);
		scripts()[0].dispatchEvent(new Event('load'));
		await vi.waitFor(() => expect(google.picker.setVisible).toHaveBeenCalledWith(true));
		google.emit({ action: 'picked', docs: [{ id: 'folder-2' }] });
		await expect(second).resolves.toBe('folder-2');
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

describe('pickDriveFile', () => {
	beforeEach(() => {
		vi.resetModules();
		document.head.innerHTML = '';
	});

	afterEach(() => {
		Reflect.deleteProperty(window, 'gapi');
		Reflect.deleteProperty(window, 'google');
	});

	it('shows Picker on the one file and resolves the picked file ID', async () => {
		const { pickDriveFile } = await import('./googlePicker');
		const picked = pickDriveFile({ ...options, fileId: 'zip-1' });
		const google = installGoogle();
		scripts()[0].dispatchEvent(new Event('load'));
		await vi.waitFor(() => expect(google.picker.setVisible).toHaveBeenCalledWith(true));

		expect(google.docsView).toHaveBeenCalledWith('docs');
		expect(google.view.setFileIds).toHaveBeenCalledWith('zip-1');
		expect(google.view.setIncludeFolders).not.toHaveBeenCalled();
		expect(google.builder.setOAuthToken).toHaveBeenCalledWith('token-1');
		expect(google.builder.setDeveloperKey).toHaveBeenCalledWith('key-1');
		expect(google.builder.setAppId).toHaveBeenCalledWith('1234');

		google.emit({ action: 'picked', docs: [{ id: 'zip-1' }] });
		await expect(picked).resolves.toBe('zip-1');
		expect(google.picker.dispose).toHaveBeenCalledOnce();
	});

	it('resolves null and disposes the picker when it is closed', async () => {
		const { pickDriveFile } = await import('./googlePicker');
		const picked = pickDriveFile({ ...options, fileId: 'zip-1' });
		const google = installGoogle();
		scripts()[0].dispatchEvent(new Event('load'));
		await vi.waitFor(() => expect(google.picker.setVisible).toHaveBeenCalled());

		google.emit({ action: 'cancel' });
		await expect(picked).resolves.toBeNull();
		expect(google.picker.dispose).toHaveBeenCalledOnce();
	});
});
