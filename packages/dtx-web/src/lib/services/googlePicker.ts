/**
 * Google Picker for choosing a Drive folder or one existing Drive file. Its
 * script is loaded on first use only. The access token goes straight to the
 * Picker, which is disposed when it closes.
 */

const PICKER_SCRIPT_URL = 'https://apis.google.com/js/api.js';
const FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder';

/** The parts of `google.picker` used here. */
type PickerData = Record<string, unknown>;
type DocsView = {
	setIncludeFolders: (include: boolean) => DocsView;
	setSelectFolderEnabled: (enabled: boolean) => DocsView;
	setMimeTypes: (mimeTypes: string) => DocsView;
	/** Shows only these file IDs, as one comma-separated string. */
	setFileIds: (fileIds: string) => DocsView;
};
type Picker = { setVisible: (visible: boolean) => void; dispose: () => void };
type PickerBuilder = {
	addView: (view: DocsView) => PickerBuilder;
	setOAuthToken: (token: string) => PickerBuilder;
	setDeveloperKey: (key: string) => PickerBuilder;
	setAppId: (appId: string) => PickerBuilder;
	setCallback: (callback: (data: PickerData) => void) => PickerBuilder;
	build: () => Picker;
};
type PickerApi = {
	PickerBuilder: new () => PickerBuilder;
	DocsView: new (viewId: string) => DocsView;
	ViewId: { FOLDERS: string; DOCS: string };
	Action: { PICKED: string; CANCEL: string; ERROR: string };
	Response: { ACTION: string; DOCUMENTS: string };
	Document: { ID: string };
};
/** Config form of `gapi.load`: the module callback plus its failure paths. */
type GapiLoadConfig = {
	callback: () => void;
	onerror: () => void;
	timeout: number;
	ontimeout: () => void;
};
type PickerWindow = Window & {
	gapi?: { load: (name: string, config: GapiLoadConfig) => void };
	google?: { picker: PickerApi };
};

const PICKER_LOAD_TIMEOUT_MS = 10_000;

let pickerApi: Promise<PickerApi> | null = null;

const loadPickerApi = (): Promise<PickerApi> => {
	pickerApi ??= new Promise<PickerApi>((resolve, reject) => {
		const script = document.createElement('script');
		const fail = (): void => {
			// Forget the failed attempt so the next click tries again.
			script.remove();
			pickerApi = null;
			reject(new Error('Google Picker failed to load'));
		};
		script.src = PICKER_SCRIPT_URL;
		script.onload = () => {
			const loaded = window as PickerWindow;
			if (!loaded.gapi) return fail();
			loaded.gapi.load('picker', {
				callback: () => {
					const picker = loaded.google?.picker;
					if (picker) resolve(picker);
					else fail();
				},
				onerror: fail,
				timeout: PICKER_LOAD_TIMEOUT_MS,
				ontimeout: fail
			});
		};
		script.onerror = fail;
		document.head.appendChild(script);
	});
	return pickerApi;
};

export type DriveFolderPickerOptions = {
	accessToken: string;
	/** Browser API key. */
	apiKey: string;
	/** Google Cloud project number; it ties picked files to this app. */
	appId: string;
};

export type DriveFilePickerOptions = DriveFolderPickerOptions & {
	/** The only file Picker shows. */
	fileId: string;
};

/** Shows Picker with one view. Resolves the first picked document ID, or null if closed. */
const showPicker = (
	api: PickerApi,
	{ accessToken, apiKey, appId }: DriveFolderPickerOptions,
	view: DocsView
): Promise<string | null> =>
	new Promise((resolve, reject) => {
		const picker: Picker = new api.PickerBuilder()
			.addView(view)
			.setOAuthToken(accessToken)
			.setDeveloperKey(apiKey)
			.setAppId(appId)
			.setCallback((data) => {
				const action = data[api.Response.ACTION];
				if (action === api.Action.PICKED) {
					const docs = data[api.Response.DOCUMENTS] as
						Record<string, string>[] | undefined;
					const id = docs?.[0]?.[api.Document.ID];
					picker.dispose();
					if (id) resolve(id);
					else reject(new Error('Google Picker did not return an ID'));
				} else if (action === api.Action.CANCEL) {
					picker.dispose();
					resolve(null);
				} else if (action === api.Action.ERROR) {
					picker.dispose();
					reject(new Error('Google Picker reported an error'));
				}
			})
			.build();
		picker.setVisible(true);
	});

/** Opens Picker on folders. Resolves the chosen folder ID, or null if closed. */
export const pickDriveFolder = async (
	options: DriveFolderPickerOptions
): Promise<string | null> => {
	const api = await loadPickerApi();
	const view = new api.DocsView(api.ViewId.FOLDERS)
		.setIncludeFolders(true)
		.setSelectFolderEnabled(true)
		.setMimeTypes(FOLDER_MIME_TYPE);
	return showPicker(api, options, view);
};

/**
 * Opens Picker on one existing file, so the app is granted access to that file
 * alone. Resolves the picked file ID, or null if closed.
 */
export const pickDriveFile = async ({
	fileId,
	...options
}: DriveFilePickerOptions): Promise<string | null> => {
	const api = await loadPickerApi();
	const view = new api.DocsView(api.ViewId.DOCS).setFileIds(fileId);
	return showPicker(api, options, view);
};
