import * as React from "react";
import { AlertTriangle, Home, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";

interface AppErrorBoundaryProps {
  children: React.ReactNode;
  onResetToHome?: () => void;
}

interface AppErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

export class AppErrorBoundary extends React.Component<
  AppErrorBoundaryProps,
  AppErrorBoundaryState
> {
  state: AppErrorBoundaryState = {
    hasError: false,
    errorMessage: "",
  };

  static getDerivedStateFromError(error: Error): AppErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message || "页面渲染发生异常",
    };
  }

  override render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div className="flex min-h-[320px] items-center justify-center p-6">
        <Card className="w-full max-w-md py-0">
          <Empty className="py-10">
            <EmptyHeader>
              <EmptyMedia variant="icon" className="bg-destructive/10 text-destructive">
                <AlertTriangle className="size-5" />
              </EmptyMedia>
              <EmptyTitle className="text-base">页面加载异常</EmptyTitle>
              <EmptyDescription className="text-xs break-words">
                {this.state.errorMessage || "可能由于服务已更新或页面脚本加载失败，请刷新重试。"}
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent className="flex-row flex-wrap justify-center gap-2">
              <Button size="sm" onClick={() => window.location.reload()}>
                <RefreshCw className="size-3.5" />
                刷新页面
              </Button>
              {this.props.onResetToHome && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    this.setState({ hasError: false, errorMessage: "" });
                    this.props.onResetToHome?.();
                  }}
                >
                  <Home className="size-3.5" />
                  返回首页
                </Button>
              )}
            </EmptyContent>
          </Empty>
        </Card>
      </div>
    );
  }
}
