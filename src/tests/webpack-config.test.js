const { spawnSync } = require('child_process');

test('webpack configuration loads without Firebase environment variables', () => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
        if (key.startsWith('FIREBASE_')) delete env[key];
    }

    const result = spawnSync(process.execPath, ['-e', "require('./webpack.config.js')"], {
        cwd: process.cwd(),
        env,
        encoding: 'utf8',
    });

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
});
