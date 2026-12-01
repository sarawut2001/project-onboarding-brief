export interface Order {
  id: string;
  payment: "paid" | "pending";
  totalCents: number;
}

export class OrderStore {
  private orders = new Map<string, Order>();

  save(order: Order): void {
    this.orders.set(order.id, order);
  }

  find(orderId: string): Order | undefined {
    return this.orders.get(orderId);
  }
}
