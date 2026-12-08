// webdav.js —— 极简 WebDAV 客户端，只用 Node 内置模块
// 支持 Basic 认证、PROPFIND 列目录、PUT 上传、GET 下载、MKCOL 建目录。

const nodeHttp = require('http');
const nodeHttps = require('https');

const WebDAV = (function () {
    'use strict';

    const TIMEOUT_MS = 15000;
    const MAX_REDIRECTS = 3;

    function baseOf(urlString) {
        let u;
        try {
            u = new URL(String(urlString || '').trim());
        } catch (e) {
            throw new Error('WebDAV 地址格式不正确');
        }
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
            throw new Error('WebDAV 地址只支持 http / https');
        }
        return {
            protocol: u.protocol,
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname.replace(/\/+$/, '')
        };
    }

    function authHeader(cfg) {
        if (!cfg.username) return {};
        const token = Buffer.from((cfg.username || '') + ':' + (cfg.password || ''), 'utf8').toString('base64');
        return { Authorization: 'Basic ' + token };
    }

    function fullUrl(cfg, relPath) {
        const base = baseOf(cfg.url);
        const tail = String(relPath || '').split('/').filter(Boolean).map(encodeURIComponent).join('/');
        return base.protocol + '//' + base.hostname + (base.port === 80 || base.port === 443 ? '' : ':' + base.port) +
            base.path + (tail ? '/' + tail : '');
    }

    function rawRequest(cfg, method, relPath, options, redirects) {
        const base = baseOf(cfg.url);
        const tail = String(relPath || '').split('/').filter(Boolean).map(encodeURIComponent).join('/');
        const pathname = base.path + (tail ? '/' + tail : '');
        const opts = options || {};
        const headers = Object.assign({}, authHeader(cfg), {
            'User-Agent': 'RPGManager-Desktop/1.0'
        }, opts.headers || {});

        const body = opts.body || null;
        if (body && !headers['Content-Length']) headers['Content-Length'] = body.length;

        return new Promise(function (resolve, reject) {
            const transport = base.protocol === 'https:' ? nodeHttps : nodeHttp;
            const req = transport.request({
                hostname: base.hostname,
                port: base.port,
                path: pathname,
                method: method,
                headers: headers,
                signal: opts.signal || undefined
            }, function (res) {
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                    res.resume();
                    if ((redirects || 0) >= MAX_REDIRECTS) {
                        reject(new Error('WebDAV 重定向次数过多'));
                        return;
                    }
                    const next = new URL(res.headers.location, fullUrl(cfg, relPath));
                    rawRequest(
                        Object.assign({}, cfg, { url: next.origin + next.pathname + next.search }),
                        method, '', opts, (redirects || 0) + 1
                    ).then(resolve, reject);
                    return;
                }
                const chunks = [];
                res.on('data', function (chunk) { chunks.push(chunk); });
                res.on('error', reject);
                res.on('end', function () {
                    resolve({
                        status: res.statusCode,
                        headers: res.headers,
                        body: Buffer.concat(chunks)
                    });
                });
            });
            req.on('error', reject);
            req.setTimeout(TIMEOUT_MS, function () { req.destroy(new Error('WebDAV 请求超时')); });
            if (body) req.write(body);
            req.end();
        });
    }

    function parsePropfind(xml) {
        const out = [];
        const re = /<(?:[\w-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?response>/gi;
        let match;
        while ((match = re.exec(xml)) !== null) {
            const block = match[1];
            const hrefMatch = /(?:<|\s)(?:[\w-]+:)?href\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?href>/i.exec(block);
            if (!hrefMatch) continue;
            let href = hrefMatch[1].trim();
            try { href = decodeURIComponent(href); } catch (e) { }
            href = href.split('?')[0].replace(/\/+$/, '');
            const name = href.split('/').pop();
            if (!name) continue;
            const sizeMatch = /<(?:[\w-]+:)?getcontentlength\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?getcontentlength>/i.exec(block);
            const timeMatch = /<(?:[\w-]+:)?getlastmodified\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?getlastmodified>/i.exec(block);
            const statusMatch = /<(?:[\w-]+:)?status\b[^>]*>HTTP\/[\d.]+\s+(\d+)/i.exec(block);
            out.push({
                name: name,
                href: href,
                isDir: /<(?:[\w-]+:)?resourcetype\b[^>]*>[\s\S]*?<(?:[\w-]+:)?collection\b/i.test(block),
                size: sizeMatch ? Number(sizeMatch[1]) : null,
                mtimeMs: timeMatch ? Date.parse(timeMatch[1]) : null,
                status: statusMatch ? Number(statusMatch[1]) : null
            });
        }
        return out;
    }

    async function propfind(cfg, relPath, depth, signal) {
        const res = await rawRequest(cfg, 'PROPFIND', relPath, {
            headers: { Depth: String(depth === undefined ? 1 : depth) },
            signal: signal
        });
        if (res.status >= 400) throw new Error('读取目录失败（HTTP ' + res.status + '）');
        return parsePropfind(res.body.toString('utf8'));
    }

    async function listDir(cfg, relPath, signal) {
        const parentName = String(relPath || '').split('/').filter(Boolean).pop() || '';
        const entries = await propfind(cfg, relPath, 1, signal);
        return entries.filter(function (entry) {
            // 过滤 PROPFIND 响应里的目录自身
            return !(entry.isDir && entry.name === parentName);
        });
    }

    async function mkdir(cfg, relPath, signal) {
        let current = '';
        for (const part of String(relPath || '').split('/').filter(Boolean)) {
            current = current ? current + '/' + part : part;
            const res = await rawRequest(cfg, 'MKCOL', current, { signal: signal });
            if (res.status >= 400 && res.status !== 405) {
                throw new Error('创建远程目录失败（HTTP ' + res.status + '）');
            }
        }
    }

    async function upload(cfg, relPath, data, signal) {
        const res = await rawRequest(cfg, 'PUT', relPath, {
            body: data,
            headers: { 'Content-Type': 'application/octet-stream' },
            signal: signal
        });
        if (res.status < 200 || res.status >= 300) {
            throw new Error('上传失败（HTTP ' + res.status + '）');
        }
        return res.headers;
    }

    async function download(cfg, relPath, signal) {
        const res = await rawRequest(cfg, 'GET', relPath, { signal: signal });
        if (res.status < 200 || res.status >= 300) {
            throw new Error('下载失败（HTTP ' + res.status + '）');
        }
        return res.body;
    }

    async function test(cfg) {
        await propfind(cfg, '', 0);
        return true;
    }

    return {
        test: test,
        listDir: listDir,
        mkdir: mkdir,
        upload: upload,
        download: download,
        fullUrl: fullUrl
    };
})();
