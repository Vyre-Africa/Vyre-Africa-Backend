import * as http from "http";
import app from "./app";
import env from "./config/env.config";
// import './workers/order.worker';
import logger from "./config/logger";
// import cron from 'node-cron';
// import adminBroadcastController from "./controllers/admin/admin.broadcast.controller";
// import orderController from "./controllers/order.controller";
// import paystackService from "./services/paystack.service";
// import flutterwaveService from "./services/flutterwave.service";
// import pairService from "./services/pair.service";

const server = http.createServer(app);


server.listen(env.port, async() => {
	console.log(`Listening on port ${env.port}`);
	logger.info(`Server running on port ${env.port}`);

	// ── Rail fee estimates ────────────────────────────────────────────
	//
	// Nothing to load. railFeeFor() prices from the constants in
	// railFee.service.ts and reads neither the cache nor the RailFee table,
	// so there is no boot step and one less thing that can fail here.
	//
	// This used to `await loadRailFees(true)`. On Cloud Run that query died
	// with (EAUTHTIMEOUT) on railFee.findMany, so the cache was empty there
	// while the VM's was full — the same corridor priced differently
	// depending on which process answered the request. See the note on
	// railFeeFor() for how to re-enable learned fees, and why both halves
	// have to be restored together.

	// Only start workers if enabled via environment variable
	const START_WORKERS = process.env.START_WORKERS === 'true';
	
	if (START_WORKERS) {
		try {
			console.log('🔧 Starting background workers...');
			const { startGeneralWorker, startSweepWorkers, scheduleRecurringJobs } = await import('./workers/general.worker');

			startGeneralWorker();
            startSweepWorkers();
			await scheduleRecurringJobs();

			console.log('✅ All workers started successfully');

		} catch (err) {
			console.error('❌ Failed to start workers:', err);
			// Don't crash the server if worker fails
		}
	} else {
		console.log('⏭️  Workers disabled (API only mode)');
	}
});

