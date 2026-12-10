import {bindings, defineConfig} from 'cf/config';

export default defineConfig({
    worker: {
        name: 'bfban-drive-media',
        entrypoint: './index.js',
        compatibilityDate: '2026-12-10',
        domains: ['media.bfban.com'],
        env: {
            BFBAN_API_ORIGIN: bindings.text('https://api.bfban.com'),
            DRIVE_WORKER_KEY: bindings.secret(),
        },
        observability: {
            enabled: true,
            logs: {enabled: true, invocationLogs: false},
            traces: {enabled: true, headSamplingRate: 0.01},
        },
    },
});
