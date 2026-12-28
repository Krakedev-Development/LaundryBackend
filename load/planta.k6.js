// Carga que imita la pantalla Planta: lista de pedidos por varios estados y detalle de los primeros.
// Uso: k6 run -e K6_EMAIL=... -e K6_PASSWORD=... load/planta.k6.js
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'http://localhost:4000/api/v1';
const EMAIL = __ENV.K6_EMAIL;
const PASSWORD = __ENV.K6_PASSWORD;
const DETAIL_COUNT = Number(__ENV.K6_DETAIL_COUNT || 5);
// Estados válidos de OrderStatus separados por coma (máximo 20); ver src/orders/order-status-filter.ts.
const STATUSES =
  __ENV.K6_STATUSES || 'AT_FACILITY,WEIGHING,INSPECTION,IN_PROCESS,QUALITY_CONTROL,READY_FOR_DELIVERY';

const responses429 = new Counter('responses_429');

export const options = {
  scenarios: {
    planta: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '30s', target: 20 },
        { duration: '1m', target: 20 },
        { duration: '15s', target: 0 },
      ],
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<800'],
    responses_429: ['count==0'],
  },
};

export function setup() {
  if (!EMAIL || !PASSWORD) throw new Error('Defina K6_EMAIL y K6_PASSWORD.');
  const res = http.post(
    `${BASE_URL}/auth/login`,
    JSON.stringify({ email: EMAIL, password: PASSWORD }),
    { headers: { 'Content-Type': 'application/json' } },
  );
  if (res.status !== 200 && res.status !== 201)
    throw new Error(`Login fallido (${res.status}).`);
  return { token: res.json('tokens.accessToken') };
}

function track(res) {
  if (res.status === 429) responses429.add(1);
}

export default function (data) {
  const params = { headers: { Authorization: `Bearer ${data.token}` } };

  const list = http.get(`${BASE_URL}/orders?status=${STATUSES}`, params);
  track(list);
  const listOk = check(list, {
    'lista 200': (r) => r.status === 200,
    'sin 429': (r) => r.status !== 429,
  });

  if (listOk) {
    const orders = list.json('data') || [];
    for (const order of orders.slice(0, DETAIL_COUNT)) {
      const detail = http.get(`${BASE_URL}/orders/${order.id}`, params);
      track(detail);
      check(detail, {
        'detalle 200': (r) => r.status === 200,
        'sin 429': (r) => r.status !== 429,
      });
    }
  }

  sleep(1);
}
