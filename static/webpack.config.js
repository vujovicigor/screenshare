const path = require('path');
const webpack = require('webpack');

module.exports = {
    entry: './app.js',
    output: { path: path.resolve(__dirname, 'js'), filename: 'bundle.js' },
    module: {
        rules: [{ test: /\.html$/, type: 'asset/source' }],
    },
    resolve: {
        fallback: { buffer: require.resolve('buffer/') },
    },
    plugins: [
        new webpack.ProvidePlugin({ Buffer: ['buffer', 'Buffer'], process: 'process/browser' }),
    ],
    performance: { hints: false },
};
