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
	// OUTSIDE the START_WORKERS block on purpose. railFeeFor() is read
	// synchronously on the HTTP path by feePreview.service and
	// payoutQuote.service, so an API-only process needs this cache every
	// bit as much as a worker does.
	//
	// Until this call existed, loadRailFees() was never invoked from
	// anywhere: the cache was empty at every boot, railFeeFor() returned
	// `cache.get(rail) ?? seedFor(rail)` and therefore ALWAYS the family
	// prior, and the RailFee table was never read. Every Naira payout was
	// freezing the $3.54 AFRICAN_BANK prior against a real fee of about
	// four cents.
	//
	// The measured values still have to be imported once — the RailFee
	// table is empty because recordRailFee() was never wired into the
	// Nuvion path either. Run backfillFromTransferRequests() once; the
	// history is already in TransferRequest.actualFeeUsd.
	try {
		const { loadRailFees } = await import('./services/railFee.service');
		await loadRailFees(true);
	} catch (err) {
		// Non-fatal. An empty cache falls back to the family priors, which
		// is the behaviour that has been running all along.
		logger.error('Could not load rail fee estimates', { err });
	}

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

