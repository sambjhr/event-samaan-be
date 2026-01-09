import { Router } from "express";
import {
  getProfileController,
  updateProfileController,
  uploadProfileImageController,
  changePasswordController,
} from "./profile.controller";
import { verifyToken } from "../../middlewares/jwt.middleware";
import { UploaderMiddleware } from "../../middlewares/upload.middleware";

export class ProfileRouter {
  router: Router;
  uploaderMiddleware: UploaderMiddleware;

  constructor() {
    this.router = Router();
    this.uploaderMiddleware = new UploaderMiddleware();
    this.initRoutes();
  }

  private initRoutes = () => {
    /*
     * GET PROFILE (SELF)
     * GET /api/profile
     */
    this.router.get("/", verifyToken, getProfileController);

    /*
     * UPDATE PROFILE (SELF)
     * PUT /api/profile
     */
    this.router.put("/", verifyToken, updateProfileController);

    /*
     * UPDATE PROFILE IMAGE
     * PUT /api/profile/image
     * Protected (JWT required)
     */
    this.router.put(
      "/image",
      verifyToken,
      this.uploaderMiddleware.upload().single("file"),
      uploadProfileImageController
    );

    /* CHANGE PASSWORD */
    this.router.put(
      "/change-password",
      verifyToken,
      changePasswordController
    );
  };

  getRouter = () => this.router;
}
