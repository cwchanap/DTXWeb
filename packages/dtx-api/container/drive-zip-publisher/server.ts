import { createDriveZipPublisher } from './app';

const PORT = Number(process.env.PORT ?? 8080);

const publisher = createDriveZipPublisher({
	workRoot: process.env.DRIVE_ZIP_WORK_ROOT ?? '/tmp/drive-zip-publisher',
	driveOrigin: process.env.DRIVE_API_ORIGIN
});

// Attempts left by a previous container run are removed before any request is served.
await publisher.prepareWorkRoot();

Bun.serve({
	port: PORT,
	fetch(request, server) {
		// A package or upload sends no bytes until it finishes, and a request can also wait in the
		// operation queue. Bun's 10 second idle timer would reset those mid-flight, so it is turned
		// off per request. Each operation is bounded by its own absolute deadline in app.ts.
		server.timeout(request, 0);
		return publisher.handle(request);
	},
	error(error) {
		console.error('Unhandled Drive ZIP publisher server error', error.name);
		return new Response('Internal error', { status: 500 });
	}
});
