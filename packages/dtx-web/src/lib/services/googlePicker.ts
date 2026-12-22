/**
 * Google Picker for choosing a Drive folder. Its script is loaded on first
 * use only. The access token goes straight to the Picker, which is disposed
 * when it closes.
 */

const PICKER_SCRIPT_URL = 'https://apis.google.com/js/api.js';
const FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder';

/** The parts of `google.picker` used here. */
type PickerData = Record<string, unknown>;
type DocsView = {
	setIncludeFolders: (include: boolean) => DocsView;
	setSelectFolderEnabled: (enabled: boolean) => DocsView;
	setMimeTypes: (mimeTypes: string) => DocsView;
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
	ViewId: { FOLDERS: string };
	Action: { PICKED: string; CANCEL: string; ERROR: string };
	Response: { ACTION: string; DOCUMENTS: string };
	Document: { ID: string };
};
type PickerWindow = Window & {
	gapi?: { load: (name: string, callback: () => void) => void };
	google?: { picker: PickerApi };
};

let pickerApi: Promise<PickerApi> | null = null;

const loadPickerApi = (): Promise<PickerApi> => {
	pickerApi ??= new Promise<PickerApi>((resolve, reject) => {
		const script = document.createElement('script');
		script.src = PICKER_SCRIPT_URL;
		script.onload = () => {
			const loaded = window as PickerWindow;
			loaded.gapi!.load('picker', () => resolve(loaded.google!.picker));
		};
		script.onerror = () => {
			// Forget the failed attempt so the next click tries again.
			script.remove();
			pickerApi = null;
			reject(new Error('Google Picker failed to load'));
		};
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

/** Opens Picker on folders. Resolves the chosen folder ID, or null if closed. */
export const pickDriveFolder = async ({
	accessToken,
	apiKey,
	appId
}: DriveFolderPickerOptions): Promise<string | null> => {
	const api = await loadPickerApi();
	return new Promise((resolve, reject) => {
		const view = new api.DocsView(api.ViewId.FOLDERS)
			.setIncludeFolders(true)
			.setSelectFolderEnabled(true)
			.setMimeTypes(FOLDER_MIME_TYPE);
		const picker: Picker = new api.PickerBuilder()
			.addView(view)
			.setOAuthToken(accessToken)
			.setDeveloperKey(apiKey)
			.setAppId(appId)
			.setCallback((data) => {
				const action = data[api.Response.ACTION];
				if (action === api.Action.PICKED) {
					const [folder] = data[api.Response.DOCUMENTS] as Record<string, string>[];
					picker.dispose();
					resolve(folder[api.Document.ID]);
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
};
