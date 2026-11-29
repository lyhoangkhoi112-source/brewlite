// File này chứa nghiệp vụ xử lý đơn hàng bao gồm: tạo đơn, kiểm tra tồn kho, thanh toán và điểm thưởng, tra cứu đơn, đổi trạng thái, hủy và xóa mềm
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import {
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  Prisma,
  ProductStatus,
  UserStatus,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { getNextSequentialCodeInTransaction } from '../prisma/sequential-code.js';
import { PaymentsService } from '../payments/payments.service.js';
import {
  getOrderConfirmationSelect,
  hashGuestAccessToken,
} from './order.utils.js';
import { CreateOrderDto, CreateOrderItemDto } from './dto/create-order.dto.js';

type OrderRequestItem = Pick< // Chỉ lấy các trường cần thiết từ CreateOrderItemDto để xử lý đơn hàng
  CreateOrderItemDto,
  | 'productId'
  | 'quantity'
  | 'selectedSize'
  | 'sugarLevel'
  | 'iceLevel'
  | 'selectedToppings'
>;

function getRequestItems(input: CreateOrderDto): OrderRequestItem[] {
  if (
    input.items !== undefined && //Nếu có item (nghĩa là khác undefined) thì hàm sẽ trả về items.
    input.productId === undefined &&
    input.quantity === undefined
  ) {
    return input.items;
  }

  if (
    input.items === undefined && //Nếu không có item thì hàm trả về một mảng chứa một đối tượng với productId và quantity từ input.
    input.productId !== undefined &&
    input.quantity !== undefined
  ) {
    return [{ productId: input.productId, quantity: input.quantity }]; // Trả về mảng chứa một đối tượng với productId và quantity từ input nếu không có items
  }

  throw new BadRequestException(
    'Provide either items or productId and quantity',
  );
}

@Injectable()
export class OrdersService {
  constructor(
    private readonly prisma: PrismaService, // Hỗ trợ truy cập database
    private readonly paymentsService: PaymentsService, // Hỗ trợ xử lý thanh toán cho đơn hàng
  ) {}

  async createOrder(input: CreateOrderDto) { // Tạo đơn hàng cho khách hàng vãng lai nhờ vào việc dùng id định dạng undefine
    return this.createOrderForUser(input, undefined);
  }

  async createOrderForUser( // Tạo đơn hàng cho người dùng đã xác thực hoặc khách vãng lai
    input: CreateOrderDto,
    authenticatedUserId?: string, // Nếu không có thì coi là khách vãng lai
  ) {
    const redeemPoints = input.redeemPoints ?? 0; // Lấy điểm khách hàng muốn sử dụng, mặc định là 0 nếu không có
    if (!authenticatedUserId && redeemPoints > 0) {
      throw new ForbiddenException('Đăng nhập để sử dụng điểm khách hàng');
    }
    if (input.paymentMethod && !this.paymentsService.isMockPaymentsEnabled()) { // Nếu có phương thức thanh toán nhưng mock payments bị tắt thì không cho phép request tiếp tục với phương thức đó
      throw new ForbiddenException('Mock payments are disabled in production');
    }

    const requestItems = getRequestItems(input);
    let userId: string | null = null; // khai báo biến userId có dạng string hoặc null và giá trị ban đầu là null
    if (authenticatedUserId) {
      const user = await this.prisma.user.findUnique({
        where: { id: authenticatedUserId },
        select: { id: true, status: true },
      });
      if (!user) {
        throw new NotFoundException('Không tìm thấy người dùng');
      }
      if (user.status !== UserStatus.ACTIVE) {
        throw new ForbiddenException('Tài khoản không còn hoạt động');
      }
      userId = user.id;
    }

    const shippingAddress = input.shippingAddress.trim();
    const contactPhone = input.contactPhone.trim();
    if (!shippingAddress || !contactPhone) { // Kiểm tra xem địa chỉ giao hàng và số điện thoại có bị bỏ trống không
      throw new BadRequestException(
        'Vui lòng cung cấp địa chỉ giao hàng và số điện thoại',
      );
    }

    const requestedQuantities = new Map<string, number>(); // Map có công dụng lưu trữ số lượng sản phẩm được yêu cầu theo productId
    for (const item of requestItems) {
      requestedQuantities.set(
        item.productId,
        (requestedQuantities.get(item.productId) ?? 0) + item.quantity,
      );
    }

    const guestAccessToken = userId ? null : randomBytes(32).toString('hex'); // Nếu có userId thì không cần guest token, còn không thì tạo token ngẫu nhiên cho khách hàng vãng lai
    const guestAccessTokenHash = guestAccessToken
      ? hashGuestAccessToken(guestAccessToken)
      : null; // Bây giờ kiểm tra xem có cần hash guest token hay không.

    const order = await this.prisma.$transaction(async (transaction) => { // Bắt đầu một giao dịch để đảm bảo tính toàn vẹn của đơn hàng và số lượng sản phẩm được cập nhật chính xác
      const productIds = [...requestedQuantities.keys()]; // Lấy danh sách productId từ các sản phẩm được yêu cầu trong đơn hàng
      const products = await Promise.all(
        productIds.map((productId) =>
          transaction.product.findUnique({ where: { id: productId } }),
        ),
      ); // Lấy thông tin chi tiết của từng sản phẩm từ cơ sở dữ liệu dựa trên productId
      const productsById = new Map(
        productIds.map((productId, index) => [productId, products[index]]),
      ); // Gộp productId với thông tin chi tiết của sản phẩm thành một Map để dễ tra cứu sau này

      for (const [productId, quantity] of requestedQuantities) {
        const product = productsById.get(productId);
        if (!product) { // Kiểm tra sản phẩm có tồn tại hay không
          throw new NotFoundException('Không tìm thấy sản phẩm');
        }
        if ( // Kiểm tra sản phẩm có đủ điều kiện để đặt hàng hay không (còn bán và đủ số lượng yêu cầu)
          product.status !== ProductStatus.AVAILABLE ||
          product.stockQuantity < quantity
        ) {
          throw new UnprocessableEntityException(
            'Sản phẩm hiện không đủ số lượng đặt',
          );
        }
      }

      for (const [productId, quantity] of requestedQuantities) {
        const result = await transaction.product.updateMany({
          where: {
            id: productId,
            status: ProductStatus.AVAILABLE,
            stockQuantity: { gte: quantity }, // gte: greater than or equal to - lớn hơn hoặc bằng, đảm bảo số lượng sản phẩm còn đủ để đặt hàng
          },
          data: { // Trừ tồn kho
            stockQuantity: { decrement: quantity }, // Trừ số lượng tồn kho của sản phẩm
            ...(quantity === productsById.get(productId)?.stockQuantity
              ? { status: ProductStatus.OUT_OF_STOCK }
              : {}), // Nếu số lượng tồn kho đặt bằng đúng số lượng tồn kho trước đó thì cập nhật trạng thái hết hàng còn không thì giữ nguyên
          },
        }); // Nếu thành công, sẽ có một record được cập nhật.
        // Còn nếu thất bại thì sẽ không có record nào được cập nhật dẫn đến khi lấy .count sẽ cho kết quả bằng 0, sẽ ném ra ngoại lệ UnprocessableEntityException
        if (result.count !== 1) {
          throw new UnprocessableEntityException(
            'Sản phẩm hiện không đủ số lượng đặt',
          );
        }
      }

      const orderItems = requestItems.map((item) => {
        const product = productsById.get(item.productId);
        if (!product) {
          throw new NotFoundException('Không tìm thấy sản phẩm');
        }

        const selectedSize = item.selectedSize ?? 'M';
        const sizeAdjustment =
          product.category === 'TOPPING'
            ? 0
            : selectedSize === 'S'
              ? -7_000
              : selectedSize === 'L'
                ? 7_000
                : 0;
        const unitPrice = product.basePrice.add(sizeAdjustment);
        const itemSubtotal = unitPrice.mul(item.quantity); // Cấu trúc a.mul(b) = a * b, dùng để tính tổng tiền của từng sản phẩm trong đơn hàng
        return {
          productId: product.id,
          productName: product.name,
          quantity: item.quantity,
          unitPrice,
          selectedSize, // Toán tử ?? dùng giá trị mặc định là 'M' nếu dữ liệu là null
          sugarLevel: item.sugarLevel ?? '100%',
          iceLevel: item.iceLevel ?? '100%',
          selectedToppings: JSON.stringify(item.selectedToppings ?? []),
          subtotal: itemSubtotal,
        };
      });
      const subtotal = orderItems.reduce(
        (total, item) => total.add(item.subtotal), // Cộng tất cả sản phẩm trong đơn hàng để tính tổng tiền trước khi áp dụng giảm giá
        new Prisma.Decimal(0), // Tránh sai số khi tính tiền
      );

      const maxRedeemPoints = Math.floor(
        subtotal.mul(20).div(100).div(3_000).toNumber(), //(subtotal * 20%) / 3000. toNumber() chuyển Decimal thành number
      );
      if (redeemPoints > maxRedeemPoints) {
        throw new BadRequestException(
          `Đơn hàng chỉ được đổi tối đa ${maxRedeemPoints} điểm`,
        );
      }

      const discountAmount = new Prisma.Decimal(redeemPoints * 3_000); // Tạo một object Decimal từ số điểm đổi ra tiền
      let loyaltyBalanceAfterRedemption: number | null = null; // Khai báo biến lưu số dư điểm sau khi đổi, ban đầu là null
      if (redeemPoints > 0 && userId) {
        const reservedPoints = await transaction.user.updateMany({ // Cập nhật số điểm đã đổi của người dùng trong transaction
          where: { id: userId, loyaltyPoints: { gte: redeemPoints } }, // Chỉ cập nhật nếu người dùng có đủ số điểm để đổi
          data: { loyaltyPoints: { decrement: redeemPoints } }, // Cập nhật giảm số điểm của người dùng
        });
        if (reservedPoints.count !== 1) { // Nếu không cập nhật được điểm, nghĩa là người dùng không có đủ số điểm để đổi
          throw new ConflictException(
            'Số dư điểm không đủ, vui lòng tải lại điểm khách hàng',
          );
        }
        const user = await transaction.user.findUnique({
          where: { id: userId },
          select: { loyaltyPoints: true },
        });
        if (!user) {
          throw new NotFoundException('Không tìm thấy người dùng');
        }
        loyaltyBalanceAfterRedemption = user.loyaltyPoints;
      }

      const orderCode = await getNextSequentialCodeInTransaction(
        transaction,
        'HD',
      );
      const createdOrder = await transaction.order.create({
        data: {
          orderCode,
          guestAccessTokenHash,
          userId,
          shippingAddress,
          contactPhone,
          note: input.note?.trim() || null,
          subtotal,
          discountAmount,
          totalAmount: subtotal.sub(discountAmount),
          orderItems: {
            create: orderItems,
          },
          ...(this.paymentsService.isMockPaymentsEnabled()
            ? {
                payments: {
                  create: {
                    ...this.paymentsService.createPendingPaymentData(
                      subtotal.sub(discountAmount),
                      input.paymentMethod ?? PaymentMethod.MOMO,
                    ),
                  },
                },
              }
            : {}),
        },
        select: getOrderConfirmationSelect(),
      });
      if (
        redeemPoints > 0 &&
        userId &&
        loyaltyBalanceAfterRedemption !== null
      ) {
        await transaction.loyaltyTransaction.create({
          data: {
            userId,
            orderId: createdOrder.id,
            type: 'REDEEM',
            points: redeemPoints,
            balanceAfter: loyaltyBalanceAfterRedemption,
            description: `Đổi điểm cho đơn ${createdOrder.orderCode}`,
          },
        });
      }
      return createdOrder;
    });

    return guestAccessToken ? { ...order, guestAccessToken } : order;
  }

  async getLoyaltyForUser(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        loyaltyPoints: true,
        loyaltyTransactions: {
          orderBy: { createdAt: 'desc' },
          take: 100,
          select: {
            id: true,
            type: true,
            points: true,
            balanceAfter: true,
            description: true,
            createdAt: true,
          },
        },
      },
    });
    if (!user) {
      throw new NotFoundException('Không tìm thấy người dùng');
    }
    return {
      balance: user.loyaltyPoints,
      transactions: user.loyaltyTransactions,
    };
  }

  async getOrdersForUser(userId: string) {
    const orders = await this.prisma.order.findMany({
      where: { userId, deletedAt: null },
      orderBy: { createdAt: 'desc' },
      select: this.orderHistoryWithPaymentRetrySelect(),
    });
    return orders.map(({ payments, ...order }) => ({
      ...order,
      canRetryPayment: this.paymentsService.hasCancelledMockPayment(
        order.status,
        payments,
      ),
    }));
  }

  async getStaffOrders() {
    return this.prisma.order.findMany({
      where: { deletedAt: null },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: this.staffOrderSelect(),
    });
  }

  async searchStaffOrder(orderIdentifier?: string) {
    if (typeof orderIdentifier !== 'string') {
      throw new BadRequestException('Vui lòng nhập mã đơn hàng');
    }
    const normalizedIdentifier = orderIdentifier.trim();
    if (!normalizedIdentifier) {
      throw new BadRequestException('Vui lòng nhập mã đơn hàng');
    }

    const order = await this.prisma.order.findFirst({
      where: {
        OR: [
          {
            orderCode: {
              equals: normalizedIdentifier,
              mode: 'insensitive',
            },
          },
          { id: normalizedIdentifier },
        ],
      },
      select: {
        ...this.staffOrderSelect(),
        deletedAt: true,
      },
    });
    if (!order) {
      throw new NotFoundException('Không tìm thấy đơn hàng theo mã đã nhập');
    }
    return order;
  }

  async softDeleteStaffOrder(orderId: string) {
    const order = await this.prisma.order.findFirst({
      where: {
        id: orderId,
        deletedAt: null,
        status: {
          in: [OrderStatus.READY, OrderStatus.COMPLETED, OrderStatus.CANCELLED],
        },
      },
      select: { id: true },
    });
    if (!order) {
      throw new ConflictException(
        'Chỉ có thể xóa mềm đơn sẵn sàng, đã hoàn tất hoặc đã hủy',
      );
    }

    const result = await this.prisma.order.updateMany({
      where: {
        id: orderId,
        deletedAt: null,
        status: {
          in: [OrderStatus.READY, OrderStatus.COMPLETED, OrderStatus.CANCELLED],
        },
      },
      data: { deletedAt: new Date() },
    });
    if (result.count !== 1) {
      throw new ConflictException('Đơn hàng đã được xử lý');
    }

    return { id: orderId, deletedAt: true };
  }

  private staffOrderSelect() {
    return {
      id: true,
      orderCode: true,
      status: true,
      rejectionReason: true,
      note: true,
      totalAmount: true,
      createdAt: true,
      user: { select: { fullName: true } },
      orderItems: {
        select: {
          productName: true,
          quantity: true,
          selectedSize: true,
        },
      },
      payments: {
        where: { status: PaymentStatus.PENDING },
        select: { id: true },
      },
    } satisfies Prisma.OrderSelect;
  }

  async updateStaffOrderStatus(
    orderId: string,
    status: 'CONFIRMED' | 'PREPARING' | 'READY',
  ) {
    const currentStatus = {
      [OrderStatus.CONFIRMED]: OrderStatus.PENDING,
      [OrderStatus.PREPARING]: OrderStatus.CONFIRMED,
      [OrderStatus.READY]: OrderStatus.PREPARING,
    }[status];

    return this.prisma.$transaction(async (transaction) => {
      const currentOrder = await transaction.order.findFirst({
        where: { id: orderId, status: currentStatus },
        select: {
          id: true,
          payments: {
            where: { status: PaymentStatus.PENDING },
            select: { id: true },
          },
        },
      });
      if (!currentOrder) {
        throw new ConflictException(
          'Không thể cập nhật đơn hàng vì đơn chưa ở trạng thái phù hợp',
        );
      }
      if (
        status === OrderStatus.CONFIRMED &&
        currentOrder.payments.length > 0
      ) {
        throw new ConflictException(
          'Đơn hàng chưa hoàn tất thanh toán nên chưa thể nhận',
        );
      }

      const updated = await transaction.order.updateMany({
        where: { id: orderId, status: currentStatus },
        data: { status },
      });
      if (updated.count !== 1) {
        throw new ConflictException('Đơn hàng đã được xử lý');
      }

      return transaction.order.findUniqueOrThrow({
        where: { id: orderId },
        select: this.orderHistorySelect(),
      });
    });
  }

  async rejectStaffOrder(orderId: string, reason: string) {
    const rejectionReason = reason.trim();
    if (!rejectionReason) {
      throw new BadRequestException('Vui lòng nhập lý do từ chối đơn hàng');
    }

    return this.prisma.$transaction(async (transaction) => {
      const order = await transaction.order.findFirst({
        where: { id: orderId, status: OrderStatus.PENDING },
        select: {
          id: true,
          userId: true,
          orderCode: true,
          orderItems: { select: { productId: true, quantity: true } },
        },
      });
      if (!order) {
        throw new ConflictException(
          'Chỉ có thể từ chối đơn hàng đang chờ xác nhận',
        );
      }

      const updated = await transaction.order.updateMany({
        where: { id: orderId, status: OrderStatus.PENDING },
        data: {
          status: OrderStatus.CANCELLED,
          rejectionReason,
        },
      });
      if (updated.count !== 1) {
        throw new ConflictException('Đơn hàng đã được xử lý');
      }

      await this.paymentsService.cancelPendingPayments(
        transaction,
        orderId,
        rejectionReason,
      );
      await this.paymentsService.reverseOrderLoyaltyPoints(
        transaction,
        order.id,
        order.userId,
        order.orderCode,
      );
      await this.paymentsService.restoreOrderStock(
        transaction,
        order.orderItems,
      );

      return transaction.order.findUniqueOrThrow({
        where: { id: orderId },
        select: this.orderHistorySelect(),
      });
    });
  }

  async cancelStaffOrder(orderId: string, reason?: string) {
    const cancellationReason = reason?.trim() || null;

    return this.prisma.$transaction(async (transaction) => {
      const order = await transaction.order.findFirst({
        where: {
          id: orderId,
          status: { in: [OrderStatus.PENDING, OrderStatus.CONFIRMED] },
        },
        select: {
          id: true,
          status: true,
          userId: true,
          orderCode: true,
          orderItems: { select: { productId: true, quantity: true } },
        },
      });
      if (!order) {
        throw new ConflictException(
          'Chỉ có thể hủy đơn hàng trước khi bắt đầu pha chế',
        );
      }

      const updated = await transaction.order.updateMany({
        where: {
          id: orderId,
          status: { in: [OrderStatus.PENDING, OrderStatus.CONFIRMED] },
        },
        data: {
          status: OrderStatus.CANCELLED,
          rejectionReason: cancellationReason,
        },
      });
      if (updated.count !== 1) {
        throw new ConflictException('Đơn hàng đã được xử lý');
      }

      await this.paymentsService.cancelPendingPayments(
        transaction,
        orderId,
        cancellationReason ?? 'Đơn hàng đã bị nhân viên hủy',
      );
      await this.paymentsService.reverseOrderLoyaltyPoints(
        transaction,
        order.id,
        order.userId,
        order.orderCode,
      );
      await this.paymentsService.restoreOrderStock(
        transaction,
        order.orderItems,
      );

      return transaction.order.findUniqueOrThrow({
        where: { id: orderId },
        select: this.orderHistorySelect(),
      });
    });
  }

  async getGuestOrders(accessTokens: string[]) {
    if (accessTokens.length === 0) return [];

    const orders = await this.prisma.order.findMany({
      where: {
        userId: null,
        deletedAt: null,
        guestAccessTokenHash: {
          in: accessTokens.map((token) => hashGuestAccessToken(token)),
        },
      },
      orderBy: { createdAt: 'desc' },
      select: this.orderHistoryWithPaymentRetrySelect(),
    });
    return orders.map(({ payments, ...order }) => ({
      ...order,
      canRetryPayment: this.paymentsService.hasCancelledMockPayment(
        order.status,
        payments,
      ),
    }));
  }

  async cancelOrder(
    orderId: string,
    userId: string | undefined,
    guestAccessTokens: string[],
  ) {
    const access = userId
      ? { userId }
      : {
          guestAccessTokenHash: {
            in: guestAccessTokens.map((token) => hashGuestAccessToken(token)),
          },
        };
    if (!userId && guestAccessTokens.length === 0) {
      throw new NotFoundException('Không tìm thấy đơn hàng');
    }

    return this.prisma.$transaction(async (transaction) => {
      const order = await transaction.order.findFirst({
        where: { id: orderId, ...access },
        select: {
          id: true,
          status: true,
          userId: true,
          orderCode: true,
          orderItems: {
            select: { productId: true, quantity: true },
          },
        },
      });
      if (!order) {
        throw new NotFoundException('Không tìm thấy đơn hàng');
      }
      if (
        order.status !== OrderStatus.PENDING &&
        order.status !== OrderStatus.CONFIRMED
      ) {
        throw new ConflictException(
          'Chỉ có thể hủy đơn hàng trước khi bắt đầu pha chế',
        );
      }

      const claimed = await transaction.order.updateMany({
        where: {
          id: orderId,
          status: { in: [OrderStatus.PENDING, OrderStatus.CONFIRMED] },
          ...access,
        },
        data: { status: OrderStatus.CANCELLED },
      });
      if (claimed.count !== 1) {
        throw new ConflictException('Đơn hàng đã được xử lý');
      }

      await this.paymentsService.cancelPendingPayments(
        transaction,
        orderId,
        'Đơn hàng đã được khách hàng hủy',
      );
      await this.paymentsService.reverseOrderLoyaltyPoints(
        transaction,
        order.id,
        order.userId,
        order.orderCode,
      );
      await this.paymentsService.restoreOrderStock(
        transaction,
        order.orderItems,
      );

      return transaction.order.findUniqueOrThrow({
        where: { id: orderId },
        select: this.orderHistorySelect(),
      });
    });
  }

  private orderHistorySelect() {
    return {
      id: true,
      orderCode: true,
      status: true,
      subtotal: true,
      discountAmount: true,
      totalAmount: true,
      shippingAddress: true,
      contactPhone: true,
      note: true,
      rejectionReason: true,
      createdAt: true,
      orderItems: {
        include: { product: { select: { category: true } } },
      },
    } satisfies Prisma.OrderSelect;
  }

  private orderHistoryWithPaymentRetrySelect() {
    return {
      ...this.orderHistorySelect(),
      payments: {
        orderBy: { createdAt: 'desc' },
        take: 1,
        select: { status: true, failureReason: true },
      },
    } satisfies Prisma.OrderSelect;
  }
}
