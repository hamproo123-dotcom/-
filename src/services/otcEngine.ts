import { 
  markets_real, markets_demo, 
  history_real, history_demo, 
  currentCandles_real, currentCandles_demo,
  saveCandleToDB_v2, TIMEFRAMES, timeframeSecondsMap
} from './marketService.ts';
import { getIO } from './socketService.ts';

const pairStates = new Map<string, {
  trend: number;
  trendDuration: number;
  volatilityMultiplier: number;
  lastTickTime: number;
}>();

export function updatePair(pair: string, type: 'real' | 'demo', now: number) {
  const pool = type === 'real' ? markets_real : markets_demo;
  const historyPool = type === 'real' ? history_real : history_demo;
  const candlePool = type === 'real' ? currentCandles_real : currentCandles_demo;
  
  const m = pool[pair];
  if (!m) return null;

  const stateKey = `${pair}_${type}`;
  let state = pairStates.get(stateKey);
  if (!state) {
    state = {
      trend: 0,
      trendDuration: 0,
      volatilityMultiplier: 1,
      lastTickTime: Date.now()
    };
    pairStates.set(stateKey, state);
  }

  // 1. Calculate Time Step (dt)
  const nowMs = Date.now();
  let dt = (nowMs - state.lastTickTime) / 1000; // time step in seconds
  if (dt <= 0) dt = 0.1; // Default to 100ms if call rate is too high
  if (dt > 2) dt = 0.1;  // Clamp if process suspended to prevent huge jumps
  state.lastTickTime = nowMs;

  // 2. Trend & Momentum Management (Drift term management)
  state.trendDuration -= (dt * 1000);
  if (state.trendDuration <= 0) {
    // Generate new trend: Drift can be positive, negative, or neutral
    state.trendDuration = 5000 + Math.random() * 15000; // Trends last 5-20 seconds
    const trendPower = (Math.random() - 0.5) * 2; // -1 to 1
    state.trend = trendPower * 0.0005; // Drift rate per second
    state.volatilityMultiplier = 0.8 + Math.random() * 0.4; // Subtle volatility shifts
  }

  // 3. GEOMETRIC BROWNIAN MOTION (GBM) CALCULATION
  // Formula: dS = S * (mu * dt + sigma * dW)
  // where mu is drift (trend), sigma is volatility, and dW is random shock
  
  const currentPrice = m.price;
  const mu = state.trend; // Drift (momentum)
  const sigma = (m.volatility || 0.0002) * state.volatilityMultiplier; // Volatility (diffusion)
  
  // Random shock (dW) using Standard Normal Distribution (Box-Muller transform approximation)
  const u1 = Math.random() || 0.0001; // Avoid 0
  const u2 = Math.random();
  const dW = Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2) * Math.sqrt(dt);
  
  // Geometric Brownian Motion step
  // Using log-normal property: S(t+dt) = S(t) * exp((mu - 0.5 * sigma^2) * dt + sigma * dW)
  const drift = (mu - 0.5 * Math.pow(sigma, 2)) * dt;
  const shock = sigma * dW;
  const priceMultiplier = Math.exp(drift + shock);
  
  m.price = currentPrice * priceMultiplier;

  // 4. Update all timeframes
  for (const tf of TIMEFRAMES) {
    const tfSeconds = timeframeSecondsMap[tf];
    const bucketTime = now - (now % tfSeconds);
    const activeCandle = candlePool[pair]?.[tf];

    if (!activeCandle) {
      if (!candlePool[pair]) candlePool[pair] = {};
      candlePool[pair][tf] = {
        open: m.price,
        high: m.price,
        low: m.price,
        close: m.price,
        volume: Math.random() * 5,
        openTime: bucketTime,
        closeTime: bucketTime + tfSeconds
      };
      saveCandleToDB_v2(pair, type, tf, candlePool[pair][tf]);
    } else if (bucketTime > activeCandle.openTime) {
      // ACTIVE CANDLE COMPLETED!
      const completedCandle = { ...activeCandle };

      // 1. Save completed candle permanently to database
      saveCandleToDB_v2(pair, type, tf, completedCandle);

      // 2. Push to local history cache
      if (!historyPool[pair]) historyPool[pair] = {};
      if (!historyPool[pair][tf]) historyPool[pair][tf] = [];
      const historyRow = {
        time: completedCandle.openTime,
        open: completedCandle.open,
        high: completedCandle.high,
        low: completedCandle.low,
        close: completedCandle.close,
        volume: completedCandle.volume,
        openTime: completedCandle.openTime,
        closeTime: completedCandle.closeTime
      };
      historyPool[pair][tf].push(historyRow);
      if (historyPool[pair][tf].length > 25000) historyPool[pair][tf].shift();

      // 3. Prevent gaps: Fill any gaps between completed candle and current bucketTime
      let gapTime = completedCandle.closeTime;
      while (gapTime < bucketTime) {
        const gapCandle = {
          open: completedCandle.close,
          high: completedCandle.close,
          low: completedCandle.close,
          close: completedCandle.close,
          volume: 0,
          openTime: gapTime,
          closeTime: gapTime + tfSeconds
        };

        saveCandleToDB_v2(pair, type, tf, gapCandle);

        const gapRow = {
          time: gapCandle.openTime,
          open: gapCandle.open,
          high: gapCandle.high,
          low: gapCandle.low,
          close: gapCandle.close,
          volume: gapCandle.volume,
          openTime: gapCandle.openTime,
          closeTime: gapCandle.closeTime
        };

        historyPool[pair][tf].push(gapRow);
        if (historyPool[pair][tf].length > 25000) historyPool[pair][tf].shift();

        // Emit complete for gaps too so users stay sync'd
        try {
           getIO().to(`market_${pair}_${type}`).emit('candle_complete', { pair, timeframe: tf, candle: gapRow });
        } catch(e) {
           // IO might not be initialized
        }

        gapTime += tfSeconds;
      }

      // 4. Emit completed candle to Socket.IO clients in proper format { pair, timeframe, candle }
      try {
         getIO().to(`market_${pair}_${type}`).emit('candle_complete', { pair, timeframe: tf, candle: historyRow });
      } catch(e) {
         // IO might not be initialized
      }

      // 5. Create new forming candle
      candlePool[pair][tf] = {
        open: completedCandle.close, // smooth continuation
        high: Math.max(completedCandle.close, m.price),
        low: Math.min(completedCandle.close, m.price),
        close: m.price,
        volume: Math.random() * 5,
        openTime: bucketTime,
        closeTime: bucketTime + tfSeconds
      };
      saveCandleToDB_v2(pair, type, tf, candlePool[pair][tf]);
    } else {
      // Still in the same candle: update high, low, close, and volume
      activeCandle.close = m.price;
      activeCandle.high = Math.max(activeCandle.high, m.price);
      activeCandle.low = Math.min(activeCandle.low, m.price);
      activeCandle.volume += Math.random() * 2;
      saveCandleToDB_v2(pair, type, tf, activeCandle);
    }
  }

  const active5sCandle = candlePool[pair]?.["5 seconds"];

  return {
    price: m.price,
    time: now,
    candle: active5sCandle ? {
      time: active5sCandle.openTime,
      open: active5sCandle.open,
      high: active5sCandle.high,
      low: active5sCandle.low,
      close: active5sCandle.close,
      volume: active5sCandle.volume
    } : null
  };
}
