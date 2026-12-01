import type pg from 'pg';
import { z } from 'zod';
import { Customer, Order, Ticket } from '../domain/dataset.js';
import type { TicketRepository, TicketSummary } from '../services/ports.js';

// Dates leave Postgres as text in the dataset's own formats, and every row is parsed back
// through the dataset schemas, so a column drift fails loudly here.
const TICKET_COLS = `ticket_id, customer_id, order_id, channel, subject, body,
  to_json(created_at) #>> '{}' AS created_at, status`;
const SUMMARY_COLS = `ticket_id, customer_id, order_id, channel, subject,
  to_json(created_at) #>> '{}' AS created_at, status`;
export const ORDER_COLS = `order_id, customer_id, status, placed_at::text AS placed_at,
  delivered_at::text AS delivered_at, eligible_return_until::text AS eligible_return_until,
  total::float8 AS total, currency, payment_status, tracking_number, items`;
const CUSTOMER_COLS = `customer_id, name, email, phone, tier, country,
  created_at::text AS created_at, verified, tags`;

const Summary = Ticket.omit({ body: true });
const Customers = z.array(Customer.extend({ phone: z.string().nullable() }));

const toCustomer = (row: unknown): Customer => {
  const [c] = Customers.parse([row]);
  if (c === undefined) throw new Error('unreachable');
  const { phone, ...rest } = c;
  return phone === null ? rest : { ...rest, phone };
};

// Ids share the `tkt_` prefix, so length then text is numeric order: tkt_9 before tkt_10.
export function createTicketRepository(pool: pg.Pool): TicketRepository {
  return {
    async list({ status, after, limit }) {
      const res = await pool.query(
        `SELECT ${SUMMARY_COLS} FROM trustdesk.tickets
         WHERE ($1::text IS NULL OR status = $1)
           AND ($2::text IS NULL OR (length(ticket_id), ticket_id) > (length($2), $2))
         ORDER BY length(ticket_id), ticket_id LIMIT $3`,
        [status ?? null, after ?? null, limit + 1],
      );
      const rows: TicketSummary[] = z.array(Summary).parse(res.rows);
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        tickets: page,
        next_after: rows.length > limit && last !== undefined ? last.ticket_id : null,
      };
    },

    async get(ticketId) {
      const res = await pool.query(
        `SELECT ${TICKET_COLS} FROM trustdesk.tickets WHERE ticket_id = $1`,
        [ticketId],
      );
      return res.rows[0] === undefined ? null : Ticket.parse(res.rows[0]);
    },

    async context(ticketId, related) {
      const t = await pool.query(
        `SELECT ${TICKET_COLS} FROM trustdesk.tickets WHERE ticket_id = $1`,
        [ticketId],
      );
      if (t.rows[0] === undefined) return null;
      const ticket = Ticket.parse(t.rows[0]);
      const [customer, order, orders, history] = await Promise.all([
        pool.query(`SELECT ${CUSTOMER_COLS} FROM trustdesk.customers WHERE customer_id = $1`, [
          ticket.customer_id,
        ]),
        ticket.order_id === null
          ? Promise.resolve(null)
          : pool.query(`SELECT ${ORDER_COLS} FROM trustdesk.orders WHERE order_id = $1`, [
              ticket.order_id,
            ]),
        pool.query(
          `SELECT ${ORDER_COLS} FROM trustdesk.orders
           WHERE customer_id = $1 AND order_id IS DISTINCT FROM $2
           ORDER BY placed_at DESC, order_id DESC LIMIT $3`,
          [ticket.customer_id, ticket.order_id, related],
        ),
        pool.query(
          `SELECT ${SUMMARY_COLS} FROM trustdesk.tickets
           WHERE customer_id = $1 AND ticket_id <> $2
           ORDER BY created_at DESC, ticket_id DESC LIMIT $3`,
          [ticket.customer_id, ticket.ticket_id, related],
        ),
      ]);
      // The seed's foreign keys guarantee the customer; a missing row is a broken database.
      if (customer.rows[0] === undefined) throw new Error(`ticket ${ticketId} has no customer row`);
      return {
        ticket,
        customer: toCustomer(customer.rows[0]),
        order: order?.rows[0] === undefined ? null : Order.parse(order.rows[0]),
        recent_orders: z.array(Order).parse(orders.rows),
        history: z.array(Summary).parse(history.rows),
      };
    },
  };
}
