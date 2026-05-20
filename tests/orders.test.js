const { placeOrder } = require('../refactored/orders');
const db = require('../refactored/db');
const mailer = require('../refactored/mailer');
const stripe = require('stripe')();

// Мокаємо залежності
jest.mock('../refactored/db');
jest.mock('../refactored/mailer');
jest.mock('stripe', () => {
    return jest.fn().mockImplementation(() => ({
        charges: {
            create: jest.fn()
        }
    }));
});

describe('placeOrder - Characterization & Integration Tests', () => {
    let stripeMock;

    beforeEach(() => {
        jest.clearAllMocks();
        stripeMock = stripe().charges.create;
    });

    // Кейс 1: Успішне замовлення без промокоду
    test('Should successfully place order and return order ID when items are in stock', async () => {
        db.query.mockImplementation((query, params) => {
            if (query.includes('BEGIN') || query.includes('COMMIT')) return Promise.resolve();
            if (query.includes('SELECT * FROM users')) {
                return Promise.resolve({ rows: [{ id: 1, email: 'test@example.com', stripe_id: 'cus_123' }] });
            }
            if (query.includes('SELECT * FROM products')) {
                return Promise.resolve({ rows: [{ id: 10, price: 100, stock: 5 }] });
            }
            if (query.includes('INSERT INTO orders')) {
                return Promise.resolve({ rows: [{ id: 99 }] });
            }
            if (query.includes('UPDATE products')) return Promise.resolve();
        });

        stripeMock.mockResolvedValue({ id: 'ch_123' });
        mailer.send.mockResolvedValue(true);

        const result = await placeOrder(1, [{ id: 10, qty: 2 }], 'Dnipro, Ukraine');
        
        expect(result).toBe(99);
        expect(db.query).getMockImplementation().toString().includes('COMMIT');
        expect(stripeMock).toHaveBeenCalledWith(expect.objectContaining({ amount: 20000 }));
    });

    // Кейс 2: Успішне замовлення з діючим промокодом
    test('Should apply discount when promo code is valid', async () => {
        db.query.mockImplementation((query, params) => {
            if (query.includes('SELECT * FROM users')) return Promise.resolve({ rows: [{ id: 1, stripe_id: 'cus_123' }] });
            if (query.includes('SELECT * FROM products')) return Promise.resolve({ rows: [{ id: 10, price: 100, stock: 5 }] });
            if (query.includes('SELECT * FROM promos')) return Promise.resolve({ rows: [{ discount: 0.1 }] }); // 10% знижка
            if (query.includes('INSERT INTO orders')) return Promise.resolve({ rows: [{ id: 100 }] });
            return Promise.resolve();
        });

        stripeMock.mockResolvedValue({ id: 'ch_124' });

        const result = await placeOrder(1, [{ id: 10, qty: 2 }], 'Dnipro, Ukraine', 'SAVE10');
        
        expect(result).toBe(100);
        // Сума 200 - 10% = 180 USD = 18000 центів у Stripe
        expect(stripeMock).toHaveBeenCalledWith(expect.objectContaining({ amount: 18000 }));
    });

    // Кейс 3: Користувача не знайдено
    test('Should return false and rollback if user does not exist', async () => {
        db.query.mockImplementation((query) => {
            if (query.includes('SELECT * FROM users')) return Promise.resolve({ rows: [] });
            return Promise.resolve();
        });

        const result = await placeOrder(999, [{ id: 10, qty: 1 }], 'Addr');
        expect(result).toBe(false);
        expect(db.query).toHaveBeenCalledWith('ROLLBACK');
    });

    // Кейс 4: Товар відсутній у базі
    test('Should return false if product is not found', async () => {
        db.query.mockImplementation((query) => {
            if (query.includes('SELECT * FROM users')) return Promise.resolve({ rows: [{ id: 1, stripe_id: 'cus_123' }] });
            if (query.includes('SELECT * FROM products')) return Promise.resolve({ rows: [] });
            return Promise.resolve();
        });

        const result = await placeOrder(1, [{ id: 999, qty: 1 }], 'Addr');
        expect(result).toBe(false);
        expect(db.query).toHaveBeenCalledWith('ROLLBACK');
    });

    // Кейс 5: Недостатньо товару на складі
    test('Should return false if requested quantity exceeds stock', async () => {
        db.query.mockImplementation((query) => {
            if (query.includes('SELECT * FROM users')) return Promise.resolve({ rows: [{ id: 1, stripe_id: 'cus_123' }] });
            if (query.includes('SELECT * FROM products')) return Promise.resolve({ rows: [{ id: 10, price: 50, stock: 1 }] });
            return Promise.resolve();
        });

        const result = await placeOrder(1, [{ id: 10, qty: 5 }], 'Addr');
        expect(result).toBe(false);
        expect(db.query).toHaveBeenCalledWith('ROLLBACK');
    });

    // Кейс 6: Помилка еквайрингу Stripe
    test('Should rollback database transaction if Stripe charge fails', async () => {
        db.query.mockImplementation((query) => {
            if (query.includes('SELECT * FROM users')) return Promise.resolve({ rows: [{ id: 1, stripe_id: 'cus_123' }] });
            if (query.includes('SELECT * FROM products')) return Promise.resolve({ rows: [{ id: 10, price: 50, stock: 10 }] });
            return Promise.resolve();
        });
        stripeMock.mockRejectedValue(new Error('Card declined'));

        const result = await placeOrder(1, [{ id: 10, qty: 1 }], 'Addr');
        expect(result).toBe(false);
        expect(db.query).toHaveBeenCalledWith('ROLLBACK');
    });

    // Кейс 7: Порожній список товарів (валідація бізнес-логіки)
    test('Should return false immediately if item array is empty', async () => {
        const result = await placeOrder(1, [], 'Addr');
        expect(result).toBe(false);
        expect(db.query).not.toHaveBeenCalledWith('BEGIN');
    });

    // Кейс 8: Стійкість до помилки відправки email
    test('Should still complete order even if mailer fails', async () => {
        db.query.mockImplementation((query) => {
            if (query.includes('SELECT * FROM users')) return Promise.resolve({ rows: [{ id: 1, email: 't@ex.com', stripe_id: 'cus_123' }] });
            if (query.includes('SELECT * FROM products')) return Promise.resolve({ rows: [{ id: 10, price: 10, stock: 10 }] });
            if (query.includes('INSERT INTO orders')) return Promise.resolve({ rows: [{ id: 500 }] });
            return Promise.resolve();
        });
        stripeMock.mockResolvedValue({ id: 'ch_ok' });
        mailer.send.mockRejectedValue(new Error('SMTP error')); // Помилка пошти

        const result = await placeOrder(1, [{ id: 10, qty: 1 }], 'Addr');
        expect(result).toBe(500); // Замовлення успішне
        expect(db.query).toHaveBeenCalledWith('COMMIT');
    });
});