import { Request, Response, NextFunction } from "express";
import { TransactionService } from "./transactions.service";
import { plainToInstance } from "class-transformer";
import { CreateTransactionDTO } from "./dto/create-transactions.dto";

export const createTransactionController = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const authUserId = Number(res.locals.user.id);
    const body = plainToInstance(CreateTransactionDTO, req.body);

    const transactionService = new TransactionService();
    const data = await transactionService.createTransaction(body, authUserId);

    res.status(201).json(data);
  } catch (err) {
    next(err);
  }
};
