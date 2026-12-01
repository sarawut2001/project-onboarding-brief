export interface ShippingJob {
  orderId: string;
}

export class ShippingQueue {
  private jobs: ShippingJob[] = [];

  enqueue(job: ShippingJob): void {
    this.jobs.push(job);
  }

  next(): ShippingJob | undefined {
    return this.jobs.shift();
  }
}
