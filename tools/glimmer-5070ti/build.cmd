@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "BUILD_CP="
pushd "%~dp0..\.." || exit /b 1
if not exist "ggml\src\ggml-cuda\CMakeLists.txt" (
    echo ERROR: Run this script from tools\glimmer-5070ti in the llama.cpp source tree. 1>&2
    goto fail
)

if /i "%VSCMD_ARG_TGT_ARCH%"=="x64" goto check_msvc
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
set "VSROOT="
if exist "%VSWHERE%" for /f "usebackq delims=" %%I in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VSROOT=%%I"
if not defined VSROOT goto missing_vs
set "VSCMD_START_DIR=%CD%"
call "%VSROOT%\Common7\Tools\VsDevCmd.bat" -no_logo -arch=x64 -host_arch=x64
if errorlevel 1 goto missing_vs

:check_msvc
where.exe cl.exe >nul 2>&1 || goto missing_vs
where.exe rc.exe >nul 2>&1 || goto missing_vs
set "VSCMAKE=%VSINSTALLDIR%\Common7\IDE\CommonExtensions\Microsoft\CMake"
set "PATH=%PATH%;%VSCMAKE%\CMake\bin;%VSCMAKE%\Ninja"
where.exe cmake.exe >nul 2>&1 || (
    echo ERROR: Install CMake with the Visual Studio C++ CMake tools or add CMake to PATH. 1>&2
    goto fail
)

if defined CUDA_PATH goto check_cuda
for %%I in (nvcc.exe) do set "CUDABIN=%%~dp$PATH:I"
if not defined CUDABIN goto missing_cuda
set "CUDA_PATH=%CUDABIN%.."

:check_cuda
for %%I in ("%CUDA_PATH%\.") do set "CUDA_PATH=%%~fI"
set "NVCC=%CUDA_PATH%\bin\nvcc.exe"
if not exist "%NVCC%" goto missing_cuda
set "PATH=%CUDA_PATH%\bin;%CUDA_PATH%\bin\x64;%PATH%"
"%NVCC%" --version | findstr.exe /L /C:"release 13." || goto missing_cuda

set "GEN=Ninja"
where.exe ninja.exe >nul 2>&1 || set "GEN=NMake Makefiles"
if exist "build-glimmer\Makefile" set "GEN=NMake Makefiles"
if not defined CMAKE_BUILD_PARALLEL_LEVEL set "CMAKE_BUILD_PARALLEL_LEVEL=4"
if "%GEN%"=="NMake Makefiles" set "CMAKE_BUILD_PARALLEL_LEVEL=1"

rem В русской консоли CMake и Ninja должны одинаково читать вывод cl /showIncludes.
for /f "tokens=2 delims=:" %%C in ('chcp') do set "BUILD_CP=%%C"
if defined BUILD_CP chcp 65001 >nul || goto fail

set "CUDA_CMAKE=%CUDA_PATH:\=/%"
set "NVCC_CMAKE=%NVCC:\=/%"

cmake.exe -S . -B build-glimmer -G "%GEN%" ^
    -DCMAKE_BUILD_TYPE=Release -DCMAKE_C_COMPILER=cl.exe -DCMAKE_CXX_COMPILER=cl.exe ^
    "-DCUDAToolkit_ROOT=%CUDA_CMAKE%" "-DCMAKE_CUDA_COMPILER=%NVCC_CMAKE%" ^
    -DCMAKE_CUDA_ARCHITECTURES=120a-real -DGGML_CUDA=ON ^
    -DGGML_CUDA_GRAPHS=ON -DGGML_CUDA_FA=ON -DGGML_CUDA_NCCL=OFF ^
    -DGGML_CCACHE=OFF -DGGML_BACKEND_DL=OFF -DGGML_NATIVE=ON ^
    -DLLAMA_BUILD_COMMON=ON -DLLAMA_BUILD_TOOLS=ON -DLLAMA_BUILD_SERVER=ON ^
    -DLLAMA_BUILD_APP=OFF -DLLAMA_BUILD_EXAMPLES=OFF -DLLAMA_BUILD_TESTS=OFF ^
    -DLLAMA_BUILD_UI=OFF -DLLAMA_USE_PREBUILT_UI=OFF -DLLAMA_OPENSSL=OFF
if errorlevel 1 goto fail
cmake.exe --build build-glimmer --config Release --target llama-server
if errorlevel 1 goto fail
if exist "build-glimmer\.ninja_deps" (
    ninja.exe -C build-glimmer -t deps "common\CMakeFiles\llama-common.dir\fit.cpp.obj" | findstr.exe /C:"fit.h" >nul
    if errorlevel 1 (
        echo ERROR: Ninja did not track MSVC includes. Move the old build-glimmer directory aside and build again. 1>&2
        goto fail
    )
)

set "SERVER=build-glimmer\bin\llama-server.exe"
"%SERVER%" --version || goto fail
"%SERVER%" --list-devices
if errorlevel 1 goto fail
echo Built "%CD%\%SERVER%". Verify that the device list includes the RTX 5070 Ti.
if defined BUILD_CP chcp %BUILD_CP% >nul
popd
exit /b 0

:missing_vs
echo ERROR: Install the Visual Studio Desktop development with C++ workload and Windows SDK. 1>&2
echo Use VS 2022 or VS 2026 with CUDA 13.2 or later. 1>&2
goto fail

:missing_cuda
echo ERROR: Set CUDA_PATH to an NVIDIA CUDA Toolkit 13.x folder containing bin\nvcc.exe. 1>&2
echo A GPU driver or runtime DLLs alone cannot compile CUDA sources. 1>&2

:fail
if defined BUILD_CP chcp %BUILD_CP% >nul
popd
exit /b 1
