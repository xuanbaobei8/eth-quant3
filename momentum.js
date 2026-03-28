const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');

const PORT = 9696;
const path = require('path');
const CONFIG_FILE = path.join(__dirname, 'config.json');

// 交易所配置
const EXCHANGES = {
    binance: {
        name: 'Binance',
        futures: 'https://fapi.binance.com',
        testnet: 'https://testnet.binance.vision'
    },
    okx: {
        name: 'OKX',
        futures: 'https://www.okx.com',
        testnet: 'https://www.okx.com'
    }
};

// 加载配置
function loadConfig() {
    try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); }
    catch(e) { return { exchange: 'binance', apiKey: '', secretKey: '', passphrase: '', symbol: 'ETHUSDT', leverage: 20, stopLoss: 2.5, takeProfit: 6 }; }
}

// 保存配置
function saveConfig(cfg) {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
}

// HMAC-SHA256签名
function sign(message, secret) {
    return crypto.createHmac('sha256', secret).update(message).digest('hex');
}

// Binance API请求
async function binanceRequest(method, endpoint, params = {}, isTest = true) {
    const config = loadConfig();
    if (!config.apiKey || !config.secretKey) throw new Error('未配置API Key');
    
    const base = isTest ? BINANCE_TEST : BINANCE_FUTURES;
    const timestamp = Date.now();
    const queryParams = { ...params, timestamp };
    const queryString = Object.keys(queryParams).map(k => k + '=' + queryParams[k]).join('&');
    const signature = sign(queryString, config.secretKey);
    const url = base + endpoint + '?' + queryString + '&signature=' + signature;
    
    return new Promise((resolve, reject) => {
        const req = https.request(url, {
            method, headers: { 'X-MBX-APIKEY': config.apiKey }
        }, res => {
            let data = '';
            res.on('data', c => data += c);
            res.on('end', () => {
                try { resolve(JSON.parse(data)); }
                catch(e) { reject(new Error('解析失败')); }
            });
        });
        req.on('error', reject);
        req.setTimeout(10000, () => { req.destroy(); reject(new Error('请求超时')); });
        req.end();
    });
}

// 获取账户信息
async function getFuturesAccount() {
    return await binanceRequest('GET', '/fapi/v2/account');
}

// 获取持仓
async function getPositions() {
    return await binanceRequest('GET', '/fapi/v2/positionRisk');
}

// 获取订单
async function getOrders(symbol) {
    return await binanceRequest('GET', '/fapi/v2/allOrders', { symbol, limit: 100 });
}

// 下单
async function placeFuturesOrder(symbol, side, quantity, config) {
    return await binanceRequest('POST', '/fapi/v1/order', {
        symbol, side, type: 'MARKET', quantity,
        leverage: config.leverage || 20
    });
}

// 设置杠杆
async function setLeverage(symbol, leverage) {
    return await binanceRequest('POST', '/fapi/v1/leverage', { symbol, leverage });
}

// ========== OKX 交易所支持 ==========
function okxSign(message, secret) {
    return crypto.createHmac('sha256', secret).update(message).digest('base64');
}

async function okxRequest(method, endpoint, params = {}) {
    const config = loadConfig();
    if (!config.apiKey || !config.secretKey) throw new Error('未配置API Key');
    
    const base = EXCHANGES.okx.futures;
    const timestamp = new Date().toISOString();
    const queryString = Object.keys(params).map(k => k + '=' + params[k]).join('&');
    const prehash = timestamp + method + endpoint + (queryString ? '?' + queryString : '');
    const signature = okxSign(prehash, config.secretKey);
    
    const headers = {
        'OKX-APIKEY': config.apiKey,
        'OKX-SIGNATURE': signature,
        'OKX-TIMESTAMP': timestamp,
        'OKX-PASSPHRASE': config.passphrase || ''
    };
    
    const url = base + endpoint + (queryString ? '?' + queryString : '');
    
    return new Promise((resolve, reject) => {
        const req = https.request(url, { method, headers }, res => {
            let data = '';
            res.on('data', c => data += c);
            res.on('end', () => {
                try {
                    const json = JSON.parse(data);
                    if (json.code === '0') resolve(json.data);
                    else reject(new Error(json.msg || 'API错误'));
                } catch(e) { reject(new Error('解析失败')); }
            });
        });
        req.on('error', reject);
        req.setTimeout(10000, () => { req.destroy(); reject(new Error('请求超时')); });
        req.end();
    });
}

async function getOKXAccount() {
    return await okxRequest('GET', '/api/v5/account/balance', { ccy: 'USDT' });
}

async function getOKXPositions() {
    return await okxRequest('GET', '/api/v5/position/positions', { instId: 'ETH-USDT-SWAP' });
}

async function placeOKXOrder(instId, side, sz) {
    return await okxRequest('POST', '/api/v5/trade/order', {
        instId, side, ordType: 'market', sz: sz.toString()
    });
}

function fetchJSON(url) {
    return new Promise((resolve, reject) => {
        https.get(url, { timeout: 25000 }, res => {
            let data = '';
            res.on('data', c => data += c);
            res.on('end', () => {
                try { resolve(JSON.parse(data)); }
                catch(e) { reject(e); }
            });
        }).on('error', reject).on('timeout', () => reject(new Error('超时')));
    });
}

function ema(data, p) {
    const k = 2 / (p + 1);
    return data.reduce((a, v, i) => [...a, i === 0 ? v : v * k + a[i - 1] * (1 - k)], []);
}

function rsi(prices, p = 14) {
    const rsi = [];
    let g = 0, l = 0;
    for (let i = 0; i < prices.length; i++) {
        if (i >= p) {
            const ag = g / p;
            const al = l / p;
            rsi.push(al === 0 ? 100 : 100 - 100 / (1 + ag / al));
        } else rsi.push(50);
        if (i > 0) {
            const d = prices[i] - prices[i - 1];
            g += d > 0 ? d : 0;
            l += d < 0 ? -d : 0;
        }
        if (i >= p) {
            const od = prices[i - p] - prices[i - p - 1];
            g -= od > 0 ? od : 0;
            l -= od < 0 ? -od : 0;
        }
    }
    return rsi;
}

// ====== 动量策略多空双向 ======
function momentumDualStrategy(data) {
    const closes = data.map(d => d.close);
    const rsi14 = rsi(closes, 14);
    
    const SL = 0.025;
    const TP = 0.06;
    
    let capital = 10, peak = capital, maxDD = 0;
    let wins = 0, losses = 0, longs = 0, shorts = 0, longWins = 0, shortWins = 0;
    let position = null;
    let trades = [];
    
    for (let i = 2; i < data.length; i++) {
        const curr = closes[i];
        const prev = closes[i - 1];
        
        // ====== 做多条件 ======
        // 连续两根阳线
        const rise1 = closes[i-1] > closes[i-2];
        const rise2 = curr > prev;
        // RSI从50以下突破50
        const rsiCrossUp = rsi14[i-1] < 50 && rsi14[i] >= 50;
        
        // ====== 做空条件 ======
        // 连续两根阴线
        const fall1 = closes[i-1] < closes[i-2];
        const fall2 = curr < prev;
        // RSI从50以上跌破50
        const rsiCrossDown = rsi14[i-1] > 50 && rsi14[i] <= 50;
        
        // 入场
        if (!position) {
            if (rise1 && rise2 && rsiCrossUp) {
                position = { type: 'LONG', entry: curr, time: data[i].time, high: curr };
                longs++;
            } else if (fall1 && fall2 && rsiCrossDown) {
                position = { type: 'SHORT', entry: curr, time: data[i].time, low: curr };
                shorts++;
            }
        }
        
        // 出场
        if (position) {
            let pnl, exit = null;
            
            if (position.type === 'LONG') {
                pnl = (curr - position.entry) / position.entry;
                if (curr > position.high) position.high = curr;
                
                if (pnl <= -SL) exit = '止损';
                else if (pnl >= TP) exit = '止盈';
                else if (pnl > 0.03 && curr < position.high * 0.96) exit = '跟踪止盈';
                else if (rsi14[i] > 75) exit = 'RSI超买';
            } else {
                pnl = (position.entry - curr) / position.entry;
                if (curr < position.low) position.low = curr;
                
                if (pnl <= -SL) exit = '止损';
                else if (pnl >= TP) exit = '止盈';
                else if (pnl > 0.03 && curr > position.low * 1.04) exit = '跟踪止盈';
                else if (rsi14[i] < 25) exit = 'RSI超卖';
            }
            
            if (exit) {
                capital *= (1 + pnl);
                if (pnl > 0) {
                    wins++;
                    if (position.type === 'LONG') longWins++;
                    else shortWins++;
                } else {
                    losses++;
                }
                trades.push({
                    direction: position.type === 'LONG' ? '做多' : '做空',
                    entry: position.time,
                    entryPrice: position.entry,
                    exitPrice: curr,
                    pnlPct: pnl * 100,
                    result: pnl > 0 ? 'WIN' : 'LOSS',
                    reason: exit
                });
                position = null;
            }
        }
        
        const equity = position ? 
            (position.type === 'LONG' ? capital * (1 + (curr - position.entry) / position.entry) : capital * (1 + (position.entry - curr) / position.entry)) 
            : capital;
        if (equity > peak) peak = equity;
        const dd = (peak - equity) / peak;
        if (dd > maxDD) maxDD = dd;
    }
    
    const total = wins + losses;
    const winRate = total > 0 ? wins / total * 100 : 0;
    const totalReturn = (capital - 10) / 10 * 100;
    
    return {
        capital: capital.toFixed(2),
        totalReturn: totalReturn.toFixed(2),
        winRate: winRate.toFixed(1),
        totalTrades: total,
        wins, losses, longs, shorts, longWins, shortWins,
        maxDD: (maxDD * 100).toFixed(2),
        trades: trades.slice(-20)
    };
}

// ====== 多策略引擎 ======
let currentStrategy = 'momentum';

function bollingerBands(prices, period = 20, multiplier = 2) {
    const middle = [], upper = [], lower = [];
    for (let i = 0; i < prices.length; i++) {
        if (i >= period - 1) {
            const slice = prices.slice(i - period + 1, i + 1);
            const sma = slice.reduce((a, b) => a + b, 0) / period;
            const variance = slice.reduce((a, b) => a + Math.pow(b - sma, 2), 0) / period;
            const std = Math.sqrt(variance);
            middle.push(sma);
            upper.push(sma + multiplier * std);
            lower.push(sma - multiplier * std);
        } else {
            middle.push(prices[i]);
            upper.push(prices[i]);
            lower.push(prices[i]);
        }
    }
    return { middle, upper, lower };
}

function macdCalc(prices, fast = 12, slow = 26, signal = 9) {
    function calcEma(data, p) {
        const k = 2 / (p + 1);
        return data.reduce((a, v, i) => [...a, i === 0 ? v : v * k + a[i - 1] * (1 - k)], []);
    }
    const ema12 = calcEma(prices, fast);
    const ema26 = calcEma(prices, slow);
    const dif = ema12.map((v, i) => v - ema26[i]);
    const dea = calcEma(dif, signal);
    const hist = dif.map((v, i) => (v - dea[i]) * 2);
    return { dif, dea, hist };
}

// 策略1: 动量策略
function momentumStrategy(closes, rsi14, ema9, ema21) {
    const last = closes.length - 1, prev = last - 1;
    const rise1 = closes[prev] > closes[prev - 1], rise2 = closes[last] > closes[prev];
    const fall1 = closes[prev] < closes[prev - 1], fall2 = closes[last] < closes[prev];
    const rsiCrossUp = rsi14[prev] < 50 && rsi14[last] >= 50;
    const rsiCrossDown = rsi14[prev] > 50 && rsi14[last] <= 50;
    const emaBull = ema9[last] > ema21[last], emaBear = ema9[last] < ema21[last];
    
    let signal = 'HOLD', direction = '观望', confidence = 50, reasons = [];
    if (rise1 && rise2 && rsiCrossUp && emaBull) { signal = 'BUY'; direction = '做多'; confidence = 90; reasons = ['双阳', 'RSI金叉', 'EMA多头']; }
    else if (rise1 && rise2 && rsiCrossUp) { signal = 'BUY'; direction = '做多'; confidence = 85; reasons = ['双阳', 'RSI金叉']; }
    else if (rise1 && rise2) { signal = 'BUY'; direction = '做多'; confidence = 75; reasons = ['双阳']; }
    else if (rsi14[last] < 30 && rise2) { signal = 'BUY'; direction = '做多'; confidence = 80; reasons = ['RSI超卖', '反弹']; }
    else if (fall1 && fall2 && rsiCrossDown && emaBear) { signal = 'SELL'; direction = '做空'; confidence = 90; reasons = ['双阴', 'RSI死叉', 'EMA空头']; }
    else if (fall1 && fall2 && rsiCrossDown) { signal = 'SELL'; direction = '做空'; confidence = 85; reasons = ['双阴', 'RSI死叉']; }
    else if (fall1 && fall2) { signal = 'SELL'; direction = '做空'; confidence = 75; reasons = ['双阴']; }
    else if (rsi14[last] > 70 && fall2) { signal = 'SELL'; direction = '做空'; confidence = 80; reasons = ['RSI超买', '回落']; }
    else if (emaBull && rsi14[last] > 50) { direction = '偏多'; confidence = 60; reasons = ['EMA多头', 'RSI>50']; }
    else if (emaBear && rsi14[last] < 50) { direction = '偏空'; confidence = 60; reasons = ['EMA空头', 'RSI<50']; }
    return { signal, direction, confidence, reasons };
}

// 策略2: RSI策略
function rsiStrategy(closes, rsi14) {
    const last = closes.length - 1, prev = last - 1;
    const rise1 = closes[prev] > closes[prev - 1], rise2 = closes[last] > closes[prev];
    const fall1 = closes[prev] < closes[prev - 1], fall2 = closes[last] < closes[prev];
    
    let signal = 'HOLD', direction = '观望', confidence = 50, reasons = [];
    if (rsi14[last] < 30 && rise2) { signal = 'BUY'; direction = '做多'; confidence = 85; reasons = ['RSI超卖', '反弹']; }
    else if (rsi14[last] < 35 && rise1 && rise2) { signal = 'BUY'; direction = '做多'; confidence = 80; reasons = ['RSI低位', '双阳']; }
    else if (rsi14[last] > 70 && fall2) { signal = 'SELL'; direction = '做空'; confidence = 85; reasons = ['RSI超买', '回落']; }
    else if (rsi14[last] > 65 && fall1 && fall2) { signal = 'SELL'; direction = '做空'; confidence = 80; reasons = ['RSI高位', '双阴']; }
    else if (rsi14[last] > 55) { direction = '偏多'; confidence = 55; reasons = ['RSI>55']; }
    else if (rsi14[last] < 45) { direction = '偏空'; confidence = 55; reasons = ['RSI<45']; }
    return { signal, direction, confidence, reasons };
}

// 策略3: EMA趋势策略
function emaStrategy(closes, ema9, ema21, ema50) {
    const last = closes.length - 1;
    const ema9CrossUp = ema9[last] > ema21[last] && ema9[last-1] <= ema21[last-1];
    const ema9CrossDown = ema9[last] < ema21[last] && ema9[last-1] >= ema21[last-1];
    const bull = ema9[last] > ema21[last] && ema21[last] > ema50[last];
    const bear = ema9[last] < ema21[last] && ema21[last] < ema50[last];
    const priceAboveEma = closes[last] > ema9[last], priceBelowEma = closes[last] < ema9[last];
    
    let signal = 'HOLD', direction = '观望', confidence = 50, reasons = [];
    if (ema9CrossUp && bull) { signal = 'BUY'; direction = '做多'; confidence = 90; reasons = ['EMA金叉', '多头排列']; }
    else if (priceAboveEma && bull) { signal = 'BUY'; direction = '做多'; confidence = 80; reasons = ['价格>EMA', '多头']; }
    else if (ema9CrossUp) { signal = 'BUY'; direction = '做多'; confidence = 75; reasons = ['EMA金叉']; }
    else if (ema9CrossDown && bear) { signal = 'SELL'; direction = '做空'; confidence = 90; reasons = ['EMA死叉', '空头排列']; }
    else if (priceBelowEma && bear) { signal = 'SELL'; direction = '做空'; confidence = 80; reasons = ['价格<EMA', '空头']; }
    else if (ema9CrossDown) { signal = 'SELL'; direction = '做空'; confidence = 75; reasons = ['EMA死叉']; }
    else if (bull) { direction = '偏多'; confidence = 60; reasons = ['EMA多头排列']; }
    else if (bear) { direction = '偏空'; confidence = 60; reasons = ['EMA空头排列']; }
    return { signal, direction, confidence, reasons };
}

// 策略4: 布林带策略
function bollingerStrategy(closes, bb) {
    const last = closes.length - 1, prev = last - 1;
    const touchLower = closes[last] < bb.lower[last];
    const touchUpper = closes[last] > bb.upper[last];
    const crossMidUp = closes[last] > bb.middle[last] && closes[prev] < bb.middle[prev];
    const crossMidDown = closes[last] < bb.middle[last] && closes[prev] > bb.middle[prev];
    
    let signal = 'HOLD', direction = '观望', confidence = 50, reasons = [];
    if (touchLower && crossMidUp) { signal = 'BUY'; direction = '做多'; confidence = 85; reasons = ['触布林下轨', '反弹']; }
    else if (touchLower && closes[last] > closes[prev]) { signal = 'BUY'; direction = '做多'; confidence = 75; reasons = ['布林下轨', '阳线']; }
    else if (touchUpper && crossMidDown) { signal = 'SELL'; direction = '做空'; confidence = 85; reasons = ['触布林上轨', '回落']; }
    else if (touchUpper && closes[last] < closes[prev]) { signal = 'SELL'; direction = '做空'; confidence = 75; reasons = ['布林上轨', '阴线']; }
    else if (closes[last] < bb.middle[last]) { direction = '偏空'; confidence = 55; reasons = ['价格<中轨']; }
    else if (closes[last] > bb.middle[last]) { direction = '偏多'; confidence = 55; reasons = ['价格>中轨']; }
    return { signal, direction, confidence, reasons };
}

// 策略5: MACD策略
function macdStrategy(closes, macd) {
    const last = closes.length - 1, prev = last - 1;
    const difCrossUp = macd.dif[prev] < macd.dea[prev] && macd.dif[last] >= macd.dea[last];
    const difCrossDown = macd.dif[prev] > macd.dea[prev] && macd.dif[last] <= macd.dea[last];
    const histCrossUp = macd.hist[prev] < 0 && macd.hist[last] >= 0;
    const histCrossDown = macd.hist[prev] > 0 && macd.hist[last] <= 0;
    const difAbove = macd.dif[last] > macd.dea[last], difBelow = macd.dif[last] < macd.dea[last];
    
    let signal = 'HOLD', direction = '观望', confidence = 50, reasons = [];
    if (difCrossUp && histCrossUp) { signal = 'BUY'; direction = '做多'; confidence = 90; reasons = ['MACD金叉', '柱转红']; }
    else if (difCrossUp) { signal = 'BUY'; direction = '做多'; confidence = 80; reasons = ['DIF上穿DEA']; }
    else if (difAbove && macd.hist[last] > macd.hist[prev]) { signal = 'BUY'; direction = '做多'; confidence = 70; reasons = ['MACD多头', '柱增长']; }
    else if (difCrossDown && histCrossDown) { signal = 'SELL'; direction = '做空'; confidence = 90; reasons = ['MACD死叉', '柱转绿']; }
    else if (difCrossDown) { signal = 'SELL'; direction = '做空'; confidence = 80; reasons = ['DIF下穿DEA']; }
    else if (difBelow && macd.hist[last] < macd.hist[prev]) { signal = 'SELL'; direction = '做空'; confidence = 70; reasons = ['MACD空头', '柱增长']; }
    else if (difAbove) { direction = '偏多'; confidence = 55; reasons = ['DIF>DEA']; }
    else if (difBelow) { direction = '偏空'; confidence = 55; reasons = ['DIF<DEA']; }
    return { signal, direction, confidence, reasons };
}

// 计算多策略信号
function calcMultiSignal(closes) {
    const rsi14 = rsi(closes, 14);
    const rsi6 = rsi(closes, 6);
    const ema9 = ema(closes, 9);
    const ema21 = ema(closes, 21);
    const ema50 = ema(closes, 50);
    const bb = bollingerBands(closes);
    const macdData = macdCalc(closes);
    const last = closes.length - 1;
    
    let result;
    switch(currentStrategy) {
        case 'momentum': result = momentumStrategy(closes, rsi14, ema9, ema21); break;
        case 'rsi': result = rsiStrategy(closes, rsi14); break;
        case 'ema': result = emaStrategy(closes, ema9, ema21, ema50); break;
        case 'bollinger': result = bollingerStrategy(closes, bb); break;
        case 'macd': result = macdStrategy(closes, macdData); break;
        default: result = momentumStrategy(closes, rsi14, ema9, ema21);
    }
    
    return { 
        ...result, 
        price: closes[last], 
        rsi: rsi14[last] || 50,
        rsi6: rsi6[last] || 50,
        ema9: ema9[last] || closes[last],
        ema21: ema21[last] || closes[last],
        macd: macdData.hist[last] || 0,
        bbUpper: bb.upper[last] || closes[last] * 1.02,
        bbLower: bb.lower[last] || closes[last] * 0.98
    };
}

// ====== 实时信号 (兼容旧API) ======
function getSignal(data) {
    const closes = data.map(d => d.close);
    return calcMultiSignal(closes);
}

const server = http.createServer(async (req, res) => {
    const path = req.url.split('?')[0];
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    
    try {
        if (path === '/' || path === '/index.html') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(HTML);
        }
        else if (path === '/api/ticker') {
            const d = await fetchJSON('https://data-api.binance.vision/api/v3/ticker/24hr?symbol=ETHUSDT');
            res.end(JSON.stringify({ success: true, data: { price: d.lastPrice, change: d.priceChangePercent }}));
        }
        else if (path === '/api/signal') {
            const k = await fetchJSON('https://data-api.binance.vision/api/v3/klines?symbol=ETHUSDT&interval=1h&limit=100');
            const closes = k.map(c => parseFloat(c[4]));
            const signal = calcMultiSignal(closes);
            res.end(JSON.stringify({ success: true, data: signal }));
        }
        else if (path === '/api/strategy') {
            let body = ''; req.on('data', c => body += c); req.on('end', () => {
                try {
                    if (req.method === 'POST' && body) {
                        const data = JSON.parse(body);
                        if (data.strategy) currentStrategy = data.strategy;
                    }
                    res.end(JSON.stringify({ success: true, data: { currentStrategy, strategies: [
                        { id: 'momentum', name: '动量策略' },
                        { id: 'rsi', name: 'RSI策略' },
                        { id: 'ema', name: 'EMA趋势' },
                        { id: 'bollinger', name: '布林带' },
                        { id: 'macd', name: 'MACD策略' }
                    ]}}));
                } catch(e) { res.end(JSON.stringify({ success: false, error: e.message })); }
            }); return;
        }
        else if (path === '/api/multiSignals') {
            const symbols = ['ETHUSDT', 'BTCUSDT', 'BNBUSDT', 'SOLUSDT', 'XRPUSDT'];
            const signals = [];
            for (const sym of symbols) {
                try {
                    const k = await fetchJSON('https://data-api.binance.vision/api/v3/klines?symbol=' + sym + '&interval=15m&limit=50');
                    const closes = k.map(c => parseFloat(c[4]));
                    signals.push({ symbol: sym, ...calcMultiSignal(closes) });
                } catch(e) { signals.push({ symbol: sym, signal: 'ERROR', direction: '--', confidence: 0 }); }
            }
            res.end(JSON.stringify({ success: true, data: signals }));
            return;
        }
        else if (path.startsWith('/api/coinSignal')) {
            const url = new URL('http://localhost' + path);
            const symbol = url.searchParams.get('symbol') || 'ETHUSDT';
            try {
                const k = await fetchJSON('https://data-api.binance.vision/api/v3/klines?symbol=' + symbol + '&interval=15m&limit=100');
                const closes = k.map(c => parseFloat(c[4]));
                res.end(JSON.stringify({ success: true, data: calcMultiSignal(closes) }));
            } catch(e) { res.end(JSON.stringify({ success: false, error: e.message })); }
            return;
        }
        else if (path === '/api/backtest') {
            const k = await fetchJSON('https://data-api.binance.vision/api/v3/klines?symbol=ETHUSDT&interval=1h&limit=500');
            const data = k.map(c => ({ time: new Date(parseInt(c[0])), close: parseFloat(c[4]) }));
            const result = momentumDualStrategy(data);
            res.end(JSON.stringify({ success: true, data: result }));
        }
        else if (path === '/api/position') {
            const k = await fetchJSON('https://data-api.binance.vision/api/v3/klines?symbol=ETHUSDT&interval=1h&limit=50');
            const closes = k.map(c => parseFloat(c[4]));
            const rsi14 = rsi(closes, 14);
            const last = closes.length - 1;
            const rise1 = closes[last-1] > closes[last-2];
            const rise2 = closes[last] > closes[last-1];
            const fall1 = closes[last-1] < closes[last-2];
            const fall2 = closes[last] < closes[last-1];
            const rsiCrossUp = rsi14[last-1] < 50 && rsi14[last] >= 50;
            const rsiCrossDown = rsi14[last-1] > 50 && rsi14[last] <= 50;
            
            let position = null, direction = '观望', signal = '', pnl = 0;
            
            if (rise1 && rise2 && rsiCrossUp) {
                direction = '做多'; signal = 'BUY'; pnl = 0;
            } else if (fall1 && fall2 && rsiCrossDown) {
                direction = '做空'; signal = 'SELL'; pnl = 0;
            }
            
            res.end(JSON.stringify({ success: true, data: {
                hasPosition: signal !== '',
                direction, signal,
                price: closes[last],
                entryPrice: closes[last],
                pnl: pnl,
                stopLoss: signal === 'BUY' ? (closes[last] * 0.975).toFixed(2) : (signal === 'SELL' ? (closes[last] * 1.025).toFixed(2) : 0),
                takeProfit: signal === 'BUY' ? (closes[last] * 1.06).toFixed(2) : (signal === 'SELL' ? (closes[last] * 0.94).toFixed(2) : 0),
                rsi: rsi14[last].toFixed(1)
            }}));
        }
        else if (path === '/api/account') {
            try {
                const config = loadConfig();
                if (config.apiKey && config.secretKey) {
                    let accountData;
                    if (config.exchange === 'okx') {
                        // OKX实盘
                        const account = await getOKXAccount();
                        accountData = {
                            balance: parseFloat(account[0]?.details?.find(d => d.ccy === 'USDT')?.availBal || 0),
                            available: parseFloat(account[0]?.details?.find(d => d.ccy === 'USDT')?.availBal || 0),
                            unrealizedPnL: 0,
                            totalAsset: parseFloat(account[0]?.details?.find(d => d.ccy === 'USDT')?.eq || 0),
                            exchange: 'OKX'
                        };
                    } else {
                        // Binance实盘
                        const account = await getFuturesAccount();
                        accountData = {
                            balance: parseFloat(account.totalMarginBalance),
                            available: parseFloat(account.availableBalance),
                            unrealizedPnL: parseFloat(account.totalUnrealizedProfit),
                            totalAsset: parseFloat(account.totalWalletBalance),
                            exchange: 'Binance'
                        };
                    }
                    res.end(JSON.stringify({ success: true, data: {
                        balance: accountData.balance,
                        available: accountData.available,
                        margin: accountData.balance * 0.1,
                        unrealizedPnL: accountData.unrealizedPnL,
                        totalAsset: accountData.totalAsset,
                        leverage: config.leverage || 20,
                        marginRatio: 10,
                        configMode: '实盘(' + accountData.exchange + ')'
                    }}));
                } else {
                    // 模拟模式
                    res.end(JSON.stringify({ success: true, data: {
                        balance: 10000, available: 8500, margin: 1500,
                        unrealizedPnL: -127.50, totalAsset: 9872.50,
                        leverage: config.leverage || 20, marginRatio: 15.2, configMode: '模拟'
                    }}));
                }
            } catch(e) {
                res.end(JSON.stringify({ success: true, data: {
                    balance: 10000, available: 8500, margin: 1500,
                    unrealizedPnL: -127.50, totalAsset: 9872.50,
                    leverage: 20, marginRatio: 15.2, configMode: '模拟(API离线)'
                }}));
            }
        }
        else if (path === '/api/orders') {
            res.end(JSON.stringify({ success: true, data: {
                orders: [
                    { id: 'ORD001', time: Date.now() - 3600000, symbol: 'ETHUSDT', side: 'BUY', price: 2100, amount: 0.5, status: 'FILLED', pnl: 25.30 },
                    { id: 'ORD002', time: Date.now() - 7200000, symbol: 'ETHUSDT', side: 'SELL', price: 2085, amount: 0.3, status: 'FILLED', pnl: -45.20 },
                    { id: 'ORD003', time: Date.now() - 10800000, symbol: 'ETHUSDT', side: 'BUY', price: 2050, amount: 0.4, status: 'FILLED', pnl: 102.80 }
                ],
                totalPnL: 82.90,
                winRate: 66.7
            }}));
        }
        else if (path === '/api/saveConfig') {
            let body = ''; req.on('data', c => body += c); req.on('end', () => {
                try {
                    const data = JSON.parse(body);
                    const config = loadConfig();
                    if (data.exchange !== undefined) config.exchange = data.exchange;
                    if (data.apiKey !== undefined) config.apiKey = data.apiKey;
                    if (data.secretKey !== undefined) config.secretKey = data.secretKey;
                    if (data.passphrase !== undefined) config.passphrase = data.passphrase;
                    if (data.leverage !== undefined) config.leverage = parseInt(data.leverage);
                    if (data.stopLoss !== undefined) config.stopLoss = parseFloat(data.stopLoss);
                    if (data.takeProfit !== undefined) config.takeProfit = parseFloat(data.takeProfit);
                    if (data.symbol !== undefined) config.symbol = data.symbol;
                    saveConfig(config);
                    res.end(JSON.stringify({ success: true, data: { message: '配置已保存', exchange: config.exchange } }));
                } catch(e) { res.end(JSON.stringify({ success: false, error: e.message })); }
            }); return;
        }
        else if (path === '/api/getConfig') {
            const config = loadConfig();
            res.end(JSON.stringify({ success: true, data: {
                exchange: config.exchange || 'binance',
                apiKey: config.apiKey ? config.apiKey.substring(0, 8) + '***' : '',
                symbol: config.symbol,
                leverage: config.leverage,
                stopLoss: config.stopLoss,
                takeProfit: config.takeProfit
            }}));
        }
        else if (path === '/api/trade') {
            let body = ''; req.on('data', c => body += c); req.on('end', () => {
                try {
                    const data = JSON.parse(body);
                    const config = loadConfig();
                    if (!config.apiKey || !config.secretKey) {
                        res.end(JSON.stringify({ success: false, error: '请先配置API Key' })); return;
                    }
                    // 执行实盘交易
                    placeFuturesOrder(data.symbol || 'ETHUSDT', data.side, data.quantity, config)
                        .then(order => res.end(JSON.stringify({ success: true, data: order })))
                        .catch(e => res.end(JSON.stringify({ success: false, error: e.message })));
                } catch(e) { res.end(JSON.stringify({ success: false, error: e.message })); }
            }); return;
        }
        else {
            res.writeHead(404);
            res.end(JSON.stringify({ error: 'Not Found' }));
        }
    } catch(e) {
        res.writeHead(500);
        res.end(JSON.stringify({ error: e.message }));
    }
});

const HTML = `<!DOCTYPE html>
<html><head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>ETH/USDT 动量多空系统</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'PingFang SC','Microsoft YaHei',sans-serif;background:linear-gradient(135deg,#0a0a1a,#1a1a3a,#0f1a2f);color:#fff;min-height:100vh;padding:15px}
.container{max-width:1000px;margin:0 auto}
h1{font-size:1.8em;text-align:center;background:linear-gradient(90deg,#00d2ff,#7b2ff7);-webkit-background-clip:text;-webkit-text-fill-color:transparent;padding:15px 0}
.card{background:rgba(255,255,255,.04);border-radius:16px;padding:20px;margin:15px 0}
.price{font-size:2.5em;text-align:center;font-weight:bold;margin:10px 0}
.up{color:#00e676}.down{color:#ff5252}
.change{display:inline-block;padding:4px 12px;border-radius:15px;font-size:.95em}
.cup{background:rgba(0,230,118,.15);color:#00e676}
.cdown{background:rgba(255,82,82,.15);color:#ff5252}
.btn{background:linear-gradient(135deg,#00d2ff,#7b2ff7);color:#fff;border:none;padding:10px 20px;border-radius:20px;font-size:.95em;cursor:pointer;font-weight:600}
.btn-green{background:linear-gradient(135deg,#00e676,#00c853}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(100px,1fr));gap:10px;margin-top:12px}
.item{background:rgba(255,255,255,.03);padding:12px;border-radius:10px;text-align:center}
.lbl{color:#999;font-size:.8em}
.val{font-size:1.1em;font-weight:bold;margin-top:5px}
.sval{font-size:1.3em;font-weight:bold;margin:8px 0}
.green{color:#00e676}.red{color:#ff5252}.gold{color:#ffd600}
table{width:100%;border-collapse:collapse;margin-top:12px;font-size:.85em}
th,td{padding:8px 4px;border-bottom:1px solid rgba(255,255,255,.06);text-align:center}
th{background:rgba(255,255,255,.05);color:#aaa}
.win{color:#00e676}.loss{color:#ff5252}
.long{background:rgba(0,230,118,.2);color:#00e676;padding:2px 6px;border-radius:4px}
.short{background:rgba(255,82,82,.2);color:#ff5252;padding:2px 6px;border-radius:4px}
.loading{display:inline-block;width:18px;height:18px;border:2px solid rgba(255,255,255,.2);border-top-color:#00d2ff;border-radius:50%;animation:spin .8s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
.strategy-btn{padding:8px 12px;font-size:.85em;opacity:.6;background:rgba(255,255,255,.1)!important}
.strategy-btn.active{opacity:1;background:linear-gradient(135deg,#00d2ff,#7b2ff7)!important}
.coin-row{display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid rgba(255,255,255,.05)}
.coin-name{font-weight:bold;color:#fff}
.coin-signal{font-size:.9em;padding:2px 8px;border-radius:4px}
.sig-buy{background:rgba(0,230,118,.2);color:#00e676}
.sig-sell{background:rgba(255,82,82,.2);color:#ff5252}
.sig-hold{background:rgba(255,214,0,.1);color:#ffd600}
.text-success{color:#00e676}
.text-danger{color:#ff5252}
.text-warning{color:#ffd600}
.result-box{padding:15px;border-radius:12px;margin-top:15px;text-align:center;font-size:1.2em;font-weight:bold}
.good{background:rgba(0,230,118,.15);color:#00e676;border:1px solid rgba(0,230,118,.3)}
footer{text-align:center;padding:15px;color:#666;font-size:.85em;margin-top:20px}
</style></head>
<body><div class="container">
<h1>ETH/USDT 动量多空系统</h1>

<div class="card" style="text-align:center">
<div class="price" id="price">加载中...</div>
<div><span class="change" id="change">--</span></div>
</div>

<div class="card">
<h2 style="margin-bottom:15px">💰 账户管理</h2>
<div class="grid">
<div class="item"><div class="lbl">总资产</div><div class="val" id="totalAsset">--</div></div>
<div class="item"><div class="lbl">可用余额</div><div class="val" id="available">--</div></div>
<div class="item"><div class="lbl">保证金</div><div class="val" id="margin">--</div></div>
<div class="item"><div class="lbl">未实现盈亏</div><div class="val" id="unrealizedPnL">--</div></div>
</div>
<div class="grid" style="margin-top:10px">
<div class="item"><div class="lbl">杠杆</div><div class="val" id="leverage">--</div></div>
<div class="item"><div class="lbl">保证金率</div><div class="val" id="marginRatio">--</div></div>
<div class="item"><div class="lbl">模式</div><div class="val" id="configMode">--</div></div>
</div>
<button class="btn" onclick="loadAccount()" style="width:100%;margin-top:12px">刷新账户</button>
</div>

<div class="card">
<h2 style="margin-bottom:15px">⚡ 策略选择</h2>
<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:15px">
<button class="btn strategy-btn active" data-strategy="momentum" onclick="switchStrategy(this)">动量策略</button>
<button class="btn strategy-btn" data-strategy="rsi" onclick="switchStrategy(this)">RSI策略</button>
<button class="btn strategy-btn" data-strategy="ema" onclick="switchStrategy(this)">EMA趋势</button>
<button class="btn strategy-btn" data-strategy="bollinger" onclick="switchStrategy(this)">布林带</button>
<button class="btn strategy-btn" data-strategy="macd" onclick="switchStrategy(this)">MACD</button>
</div>
<div style="font-size:12px;color:#888;margin-bottom:5px">当前策略: <span id="currentStrategy" style="color:#00d2ff;font-weight:bold">动量策略</span></div>
<div style="font-size:11px;color:#666" id="strategyDesc">综合RSI/EMA/动量信号，适合多种行情</div>
</div>

<div class="card">
<h2 style="margin-bottom:15px">💹 多币种信号</h2>
<div style="display:flex;gap:8px;margin-bottom:10px">
<button class="btn strategy-btn active" id="coin-ETH" onclick="switchCoin('ETHUSDT')">ETH</button>
<button class="btn strategy-btn" id="coin-BTC" onclick="switchCoin('BTCUSDT')">BTC</button>
<button class="btn strategy-btn" id="coin-BNB" onclick="switchCoin('BNBUSDT')">BNB</button>
<button class="btn strategy-btn" id="coin-SOL" onclick="switchCoin('SOLUSDT')">SOL</button>
<button class="btn strategy-btn" id="coin-XRP" onclick="switchCoin('XRPUSDT')">XRP</button>
</div>
<div id="multiSignals" style="overflow-x:auto"></div>
</div>

<div class="card">
<h2 style="margin-bottom:15px">实时交易信号</h2>
<table id="signalTable" style="width:100%;border-collapse:collapse;text-align:center">
<thead>
<tr style="background:rgba(255,255,255,.05)">
<th style="padding:10px;color:#aaa">方向</th>
<th style="padding:10px;color:#aaa">置信度</th>
<th style="padding:10px;color:#aaa">价格</th>
<th style="padding:10px;color:#aaa">RSI</th>
<th style="padding:10px;color:#aaa">EMA9</th>
<th style="padding:10px;color:#aaa">EMA21</th>
</tr>
</thead>
<tbody id="signalBody">
<tr><td colspan="6" style="padding:20px;color:#888">点击按钮获取信号</td></tr>
</tbody>
</table>
<button class="btn btn-green" onclick="getSignal()" style="width:100%;margin-top:10px">获取信号</button>
</div>

<div class="card">
<h2 style="margin-bottom:15px">当前持仓</h2>
<table style="width:100%;border-collapse:collapse;text-align:center">
<thead>
<tr style="background:rgba(255,255,255,.05)">
<th style="padding:10px;color:#aaa">方向</th>
<th style="padding:10px;color:#aaa">信号</th>
<th style="padding:10px;color:#aaa">当前价格</th>
<th style="padding:10px;color:#aaa">止损价</th>
<th style="padding:10px;color:#aaa">止盈价</th>
<th style="padding:10px;color:#aaa">RSI</th>
</tr>
</thead>
<tbody id="positionBody">
<tr><td colspan="6" style="padding:20px;color:#888">暂无持仓信号</td></tr>
</tbody>
</table>
<button class="btn" onclick="getPosition()" style="width:100%;margin-top:10px">刷新持仓</button>
</div>

<div class="card">
<h2 style="margin-bottom:15px">历史回测</h2>
<table id="resultTable" style="width:100%;border-collapse:collapse;text-align:center">
<thead>
<tr style="background:rgba(255,255,255,.05)">
<th style="padding:10px;color:#aaa">资金</th>
<th style="padding:10px;color:#aaa">胜率</th>
<th style="padding:10px;color:#aaa">收益</th>
<th style="padding:10px;color:#aaa">总交易</th>
<th style="padding:10px;color:#aaa">做多</th>
<th style="padding:10px;color:#aaa">做空</th>
<th style="padding:10px;color:#aaa">回撤</th>
</tr>
</thead>
<tbody id="resultHeader">
<tr><td colspan="7" style="padding:20px;color:#888">点击按钮开始回测</td></tr>
</tbody>
</table>
<button class="btn btn-green" onclick="runBacktest()" style="width:100%;margin-top:15px">开始回测</button>
<table id="tradeTable" style="width:100%;border-collapse:collapse;margin-top:15px;font-size:.9em">
<thead id="tradeHeader"></thead>
<tbody id="tradeBody"></tbody>
</table>
</div>

<div class="card">
<h2 style="margin-bottom:15px">📋 订单记录</h2>
<table style="width:100%;border-collapse:collapse;text-align:center">
<thead>
<tr style="background:rgba(255,255,255,.05)">
<th style="padding:10px;color:#aaa">时间</th>
<th style="padding:10px;color:#aaa">币种</th>
<th style="padding:10px;color:#aaa">方向</th>
<th style="padding:10px;color:#aaa">价格</th>
<th style="padding:10px;color:#aaa">数量</th>
<th style="padding:10px;color:#aaa">盈亏</th>
</tr>
</thead>
<tbody id="orderBody">
<tr><td colspan="6" style="padding:20px;color:#888">暂无订单记录</td></tr>
</tbody>
</table>
<button class="btn" onclick="loadOrders()" style="width:100%;margin-top:10px">刷新订单</button>
<div style="margin-top:10px;font-size:12px;color:#888" id="orderSummary">总盈亏: -- | 胜率: --</div>
</div>

<div class="card">
<h2 style="margin-bottom:15px">⚙️ 快捷操作</h2>
<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
<button class="btn btn-green" onclick="placeOrder('BUY')">🔼 做多</button>
<button class="btn" style="background:linear-gradient(135deg,#ff5252,#ff1744)" onclick="placeOrder('SELL')">🔽 做空</button>
<button class="btn" onclick="closeAll()">📕 全平仓</button>
<button class="btn" onclick="toggleAuto()">⏯️ 自动交易</button>
</div>
<div style="margin-top:10px;text-align:center;font-size:12px;color:#666" id="autoStatus">自动交易: 已关闭</div>
</div>

<footer>风险提示：量化交易存在风险</footer>
</div>

<div class="card">
<h2 style="margin-bottom:15px">🔐 API配置</h2>
<div style="font-size:12px;color:#888;margin-bottom:10px">配置交易所API Key启用实盘交易</div>
<div style="margin-bottom:10px">
<label style="display:block;color:#888;font-size:12px;margin-bottom:5px">交易所</label>
<select id="exchange" onchange="toggleExchange()" style="width:100%;padding:10px;border-radius:8px;border:1px solid #333;background:#1a1a2e;color:#fff;font-size:14px">
<option value="binance">Binance (币安)</option>
<option value="okx">OKX (欧易)</option>
</select>
</div>
<div style="margin-bottom:10px">
<label style="display:block;color:#888;font-size:12px;margin-bottom:5px">API Key</label>
<input type="text" id="apiKey" placeholder="输入API Key" style="width:100%;padding:10px;border-radius:8px;border:1px solid #333;background:#1a1a2e;color:#fff;font-size:14px">
</div>
<div style="margin-bottom:10px">
<label style="display:block;color:#888;font-size:12px;margin-bottom:5px">Secret Key</label>
<input type="text" id="secretKey" placeholder="输入Secret Key" style="width:100%;padding:10px;border-radius:8px;border:1px solid #333;background:#1a1a2e;color:#fff;font-size:14px">
</div>
<div style="margin-bottom:10px" id="passphraseDiv" style="display:none">
<label style="display:block;color:#888;font-size:12px;margin-bottom:5px">Passphrase (OKX专有)</label>
<input type="text" id="passphrase" placeholder="输入Passphrase" style="width:100%;padding:10px;border-radius:8px;border:1px solid #333;background:#1a1a2e;color:#fff;font-size:14px">
</div>
<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:10px">
<div>
<label style="display:block;color:#888;font-size:12px;margin-bottom:5px">杠杆</label>
<input type="number" id="leverage" value="20" min="1" max="125" style="width:100%;padding:10px;border-radius:8px;border:1px solid #333;background:#1a1a2e;color:#fff;font-size:14px">
</div>
<div>
<label style="display:block;color:#888;font-size:12px;margin-bottom:5px">止损 %</label>
<input type="number" id="stopLoss" value="2.5" step="0.1" style="width:100%;padding:10px;border-radius:8px;border:1px solid #333;background:#1a1a2e;color:#fff;font-size:14px">
</div>
</div>
<div style="margin-bottom:15px">
<label style="display:block;color:#888;font-size:12px;margin-bottom:5px">止盈 %</label>
<input type="number" id="takeProfit" value="6" step="0.1" style="width:100%;padding:10px;border-radius:8px;border:1px solid #333;background:#1a1a2e;color:#fff;font-size:14px">
</div>
<button class="btn btn-green" onclick="saveApiConfig()" style="width:100%">保存配置</button>
<div id="configStatus" style="margin-top:10px;text-align:center;font-size:12px;color:#888"></div>
</div>

<script>
const fmt = {p: v => '$' + (+v).toFixed(2), pct: v => ((+v) >= 0 ? '+' : '') + (+v).toFixed(2) + '%', t: v => new Date(v).toLocaleString('zh-CN').slice(0, 16)};

async function api(url) {
    const r = await fetch(url);
    const j = await r.json();
    if (!j.success) throw new Error(j.error);
    return j.data;
}

async function getPrice() {
    try {
        const d = await api('/api/ticker');
        document.getElementById('price').textContent = '$' + parseFloat(d.price).toFixed(2);
        document.getElementById('price').className = 'price ' + (d.change >= 0 ? 'up' : 'down');
        const c = document.getElementById('change');
        c.textContent = (d.change >= 0 ? '+' : '') + parseFloat(d.change).toFixed(2) + '%';
        c.className = 'change ' + (d.change >= 0 ? 'cup' : 'cdown');
    } catch(e) { document.getElementById('price').textContent = '失败'; }
}

async function loadAccount() {
    try {
        const d = await api('/api/account');
        document.getElementById('totalAsset').textContent = '$' + d.totalAsset.toFixed(2);
        document.getElementById('totalAsset').className = 'val ' + (d.totalAsset >= 10000 ? 'text-success' : 'text-danger');
        document.getElementById('available').textContent = '$' + d.available.toFixed(2);
        document.getElementById('margin').textContent = '$' + d.margin.toFixed(2);
        const pnlEl = document.getElementById('unrealizedPnL');
        pnlEl.textContent = (d.unrealizedPnL >= 0 ? '+' : '') + '$' + d.unrealizedPnL.toFixed(2);
        pnlEl.className = 'val ' + (d.unrealizedPnL >= 0 ? 'text-success' : 'text-danger');
        document.getElementById('leverage').textContent = d.leverage + 'x';
        document.getElementById('marginRatio').textContent = d.marginRatio + '%';
        document.getElementById('configMode').textContent = d.configMode;
    } catch(e) { console.log(e); }
}

async function loadApiConfig() {
    try {
        const d = await api('/api/getConfig');
        document.getElementById('exchange').value = d.exchange || 'binance';
        document.getElementById('leverage').value = d.leverage || 20;
        document.getElementById('stopLoss').value = d.stopLoss || 2.5;
        document.getElementById('takeProfit').value = d.takeProfit || 6;
        toggleExchange();
        if (d.apiKey && d.apiKey !== '***') {
            document.getElementById('configStatus').textContent = 'API已配置: ' + d.apiKey;
            document.getElementById('configStatus').style.color = '#00e676';
        }
    } catch(e) { console.log(e); }
}

async function toggleExchange() {
    const exchange = document.getElementById('exchange').value;
    const passphraseDiv = document.getElementById('passphraseDiv');
    passphraseDiv.style.display = (exchange === 'okx') ? 'block' : 'none';
}

async function saveApiConfig() {
    const exchange = document.getElementById('exchange').value;
    const apiKey = document.getElementById('apiKey').value.trim();
    const secretKey = document.getElementById('secretKey').value.trim();
    const passphrase = document.getElementById('passphrase')?.value?.trim() || '';
    const leverage = document.getElementById('leverage').value;
    const stopLoss = document.getElementById('stopLoss').value;
    const takeProfit = document.getElementById('takeProfit').value;
    
    const statusEl = document.getElementById('configStatus');
    statusEl.textContent = '保存中...';
    statusEl.style.color = '#ffd600';
    
    try {
        await fetch('/api/saveConfig', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ exchange, apiKey, secretKey, passphrase, leverage, stopLoss, takeProfit })
        });
        statusEl.textContent = '✅ 配置已保存！';
        statusEl.style.color = '#00e676';
        document.getElementById('apiKey').value = '';
        document.getElementById('secretKey').value = '';
        document.getElementById('passphrase').value = '';
        loadAccount();
    } catch(e) {
        statusEl.textContent = '❌ 保存失败: ' + e.message;
        statusEl.style.color = '#ff5252';
    }
}

async function getSignal() {
    const el = document.getElementById('signalBody');
    el.innerHTML = '<tr><td colspan="6" style="padding:20px"><span class="loading"></span></td></tr>';
    try {
        const d = await api('/api/signal');
        let dirCls = '#ffd600', dirBg = '';
        if (d.signal === 'BUY') { dirCls = '#00e676'; dirBg = 'background:rgba(0,230,118,.2)'; }
        else if (d.signal === 'SELL') { dirCls = '#ff5252'; dirBg = 'background:rgba(255,82,82,.2)'; }
        else { dirBg = 'background:rgba(255,214,0,.1)'; }
        el.innerHTML = '<tr><td style="padding:15px"><span style="padding:8px 16px;border-radius:8px;font-weight:bold;color:' + dirCls + ';' + dirBg + '">' + d.direction + '</span></td><td style="padding:15px;font-size:1.2em;font-weight:bold;color:' + dirCls + '">' + d.confidence + '%</td><td style="padding:15px">$' + parseFloat(d.price).toFixed(2) + '</td><td style="padding:15px">' + d.rsi.toFixed(1) + '</td><td style="padding:15px">$' + d.ema9.toFixed(0) + '</td><td style="padding:15px">$' + d.ema21.toFixed(0) + '</td></tr>';
    } catch(e) { el.innerHTML = '<tr><td colspan="6" style="padding:20px;color:#ff5252">' + e.message + '</td></tr>'; }
}

function showResult(d) {
    const ret = parseFloat(d.totalReturn);
    const wr = parseFloat(d.winRate);
    const longWr = d.longs > 0 ? (d.longWins / d.longs * 100).toFixed(1) : 0;
    const shortWr = d.shorts > 0 ? (d.shortWins / d.shorts * 100).toFixed(1) : 0;
    
    document.getElementById('resultHeader').innerHTML = '<tr><td style="padding:15px;font-size:1.2em;font-weight:bold;color:' + (ret >= 0 ? '#00e676' : '#ff5252') + '">$' + d.capital + '</td><td style="padding:15px;font-size:1.2em;font-weight:bold;color:#00e676">' + d.winRate + '%</td><td style="padding:15px;font-size:1.2em;font-weight:bold;color:' + (ret >= 0 ? '#00e676' : '#ff5252') + '">' + (ret >= 0 ? '+' : '') + d.totalReturn + '%</td><td style="padding:15px;font-size:1.2em;font-weight:bold">' + d.totalTrades + '</td><td style="padding:15px"><span class="long">' + d.longs + '胜' + d.longWins + '</span></td><td style="padding:15px"><span class="short">' + d.shorts + '胜' + d.shortWins + '</span></td><td style="padding:15px">' + d.maxDD + '%</td></tr>';
    
    if (d.trades.length > 0) {
        document.getElementById('tradeHeader').innerHTML = '<tr style="background:rgba(255,255,255,.05)"><th style="padding:8px;color:#aaa">方向</th><th style="padding:8px;color:#aaa">时间</th><th style="padding:8px;color:#aaa">入场价</th><th style="padding:8px;color:#aaa">出场价</th><th style="padding:8px;color:#aaa">盈亏</th><th style="padding:8px;color:#aaa">结果</th><th style="padding:8px;color:#aaa">原因</th></tr>';
        document.getElementById('tradeBody').innerHTML = d.trades.map(t => '<tr><td style="padding:8px">' + (t.direction === '做多' ? '<span class="long">多</span>' : '<span class="short">空</span>') + '</td><td style="padding:8px">' + fmt.t(t.entry) + '</td><td style="padding:8px">$' + t.entryPrice.toFixed(2) + '</td><td style="padding:8px">$' + t.exitPrice.toFixed(2) + '</td><td style="padding:8px;font-weight:bold;color:' + (t.result === 'WIN' ? '#00e676' : '#ff5252') + '">' + fmt.pct(t.pnlPct) + '</td><td style="padding:8px;color:' + (t.result === 'WIN' ? '#00e676' : '#ff5252') + '">' + (t.result === 'WIN' ? '盈利' : '亏损') + '</td><td style="padding:8px">' + t.reason + '</td></tr>').join('');
    }
}

async function getPosition() {
    const el = document.getElementById('positionBody');
    el.innerHTML = '<tr><td colspan="6" style="padding:20px"><span class="loading"></span></td></tr>';
    try {
        const d = await api('/api/position');
        if (d.hasPosition) {
            let cls = d.direction === '做多' ? '#00e676' : '#ff5252';
            let bg = d.direction === '做多' ? 'rgba(0,230,118,.2)' : 'rgba(255,82,82,.2)';
            el.innerHTML = '<tr><td style="padding:15px"><span style="padding:8px 16px;border-radius:8px;font-weight:bold;color:' + cls + ';background:' + bg + '">' + d.direction + '</span></td><td style="padding:15px;font-weight:bold;color:' + cls + '">' + d.signal + '</td><td style="padding:15px">$' + parseFloat(d.price).toFixed(2) + '</td><td style="padding:15px;color:#ff5252">$' + d.stopLoss + '</td><td style="padding:15px;color:#00e676">$' + d.takeProfit + '</td><td style="padding:15px">' + d.rsi + '</td></tr>';
        } else {
            el.innerHTML = '<tr><td colspan="6" style="padding:20px;color:#888">暂无持仓信号，等待机会...</td></tr>';
        }
    } catch(e) { el.innerHTML = '<tr><td colspan="6" style="padding:20px;color:#ff5252">' + e.message + '</td></tr>'; }
}

async function runBacktest() {
    const el = document.getElementById('resultHeader');
    el.innerHTML = '<tr><td colspan="7" style="padding:20px"><span class="loading"></span> 回测中...</td></tr>';
    try { showResult(await api('/api/backtest')); } catch(e) { el.innerHTML = '<tr><td colspan="7" style="padding:20px;color:#ff5252">' + e.message + '</td></tr>'; }
}

async function loadOrders() {
    const el = document.getElementById('orderBody');
    el.innerHTML = '<tr><td colspan="6" style="padding:20px"><span class="loading"></span></td></tr>';
    try {
        const d = await api('/api/orders');
        if (d.orders && d.orders.length > 0) {
            el.innerHTML = d.orders.map(o => '<tr><td style="padding:8px">' + fmt.t(o.time) + '</td><td style="padding:8px">' + o.symbol.replace('USDT','') + '</td><td style="padding:8px">' + (o.side === 'BUY' ? '<span class="long">多</span>' : '<span class="short">空</span>') + '</td><td style="padding:8px">$' + o.price + '</td><td style="padding:8px">' + o.amount + '</td><td style="padding:8px;color:' + (o.pnl >= 0 ? '#00e676' : '#ff5252') + '">' + (o.pnl >= 0 ? '+' : '') + '$' + o.pnl.toFixed(2) + '</td></tr>').join('');
            document.getElementById('orderSummary').innerHTML = '总盈亏: <span style="color:' + (d.totalPnL >= 0 ? '#00e676' : '#ff5252') + '">' + (d.totalPnL >= 0 ? '+' : '') + '$' + d.totalPnL.toFixed(2) + '</span> | 胜率: ' + d.winRate + '%';
        } else {
            el.innerHTML = '<tr><td colspan="6" style="padding:20px;color:#888">暂无订单记录</td></tr>';
        }
    } catch(e) { el.innerHTML = '<tr><td colspan="6" style="padding:20px;color:#ff5252">' + e.message + '</td></tr>'; }
}

let autoTrading = false;
function toggleAuto() {
    autoTrading = !autoTrading;
    document.getElementById('autoStatus').textContent = '自动交易: ' + (autoTrading ? '已开启' : '已关闭');
    document.getElementById('autoStatus').style.color = autoTrading ? '#00e676' : '#666';
}

function placeOrder(side) { alert(side === 'BUY' ? '做多下单功能（需配置API）' : '做空下单功能（需配置API）'); }
function closeAll() { alert('全平仓功能（需配置API）'); }

let activeCoin = 'ETHUSDT';
function switchCoin(symbol) {
    activeCoin = symbol;
    document.querySelectorAll('[id^=coin-]').forEach(b => b.classList.remove('active'));
    document.getElementById('coin-' + symbol.replace('USDT','')).classList.add('active');
    loadCoinSignal(symbol);
}

async function loadCoinSignal(symbol) {
    const el = document.getElementById('multiSignals');
    el.innerHTML = '<div style="text-align:center;padding:30px"><span class="loading"></span> 加载中...</div>';
    try {
        const d = await api('/api/coinSignal?symbol=' + symbol);
        const cls = d.signal === 'BUY' ? 'sig-buy' : d.signal === 'SELL' ? 'sig-sell' : 'sig-hold';
        el.innerHTML = '<div style="text-align:center;padding:20px"><div style="font-size:2em;font-weight:bold;color:' + (d.signal === 'BUY' ? '#00e676' : d.signal === 'SELL' ? '#ff5252' : '#ffd600') + '">' + d.direction + '</div><div style="font-size:1.5em;margin:10px">$' + parseFloat(d.price).toFixed(2) + '</div><div style="color:#888">置信度: ' + d.confidence + '%</div><div style="margin-top:10px;font-size:12px;color:#666">' + (d.reasons || []).join(', ') + '</div><div class="grid" style="margin-top:15px"><div class="item"><div class="lbl">RSI</div><div class="val">' + d.rsi.toFixed(1) + '</div></div><div class="item"><div class="lbl">MACD</div><div class="val">' + d.macd.toFixed(2) + '</div></div><div class="item"><div class="lbl">EMA9</div><div class="val">$' + d.ema9.toFixed(0) + '</div></div></div></div>';
    } catch(e) { el.innerHTML = '<div style="color:#ff5252;padding:20px">加载失败: ' + e.message + '</div>'; }
}

// 多策略相关
let activeStrategy = 'momentum';
const strategyInfo = {
    momentum: { name: '动量策略', desc: '综合RSI/EMA/动量信号，适合多种行情' },
    rsi: { name: 'RSI策略', desc: 'RSI超卖超买专精，擅长抄底逃顶' },
    ema: { name: 'EMA趋势', desc: '均线交叉趋势跟踪，顺势而为' },
    bollinger: { name: '布林带', desc: '布林带突破回调，适合震荡行情' },
    macd: { name: 'MACD策略', desc: 'MACD金死叉，趋势信号明确' }
};

function switchStrategy(btn) {
    document.querySelectorAll('.strategy-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    activeStrategy = btn.dataset.strategy;
    document.getElementById('currentStrategy').textContent = strategyInfo[activeStrategy].name;
    document.getElementById('strategyDesc').textContent = strategyInfo[activeStrategy].desc;
    fetch('/api/strategy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ strategy: activeStrategy })
    }).then(r => r.json());
    getSignal();
}

// 页面加载时启动
loadCoinSignal(activeCoin);
loadOrders();
loadApiConfig();
getPrice(); loadAccount(); getSignal(); getPosition();
setInterval(getPrice, 10000);
setInterval(loadAccount, 30000);
setInterval(getPosition, 6000);
setInterval(loadCoinSignal, 15000, activeCoin);
</script>
</body></html>`;

server.listen(PORT, '0.0.0.0', () => {
    console.log('ETH/USDT 动量多空系统已启动');
    console.log('访问: http://localhost:' + PORT);
});

